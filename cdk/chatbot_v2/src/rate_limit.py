"""Per-user chat turn limit (security review M3).

Each chat turn runs Sonnet generation, a Haiku evaluation and retrieval, and
nothing else limited how many turns one user could run: a script could spend
Bedrock money and Lambda concurrency as fast as the WAF's per-IP rule allowed.

One DynamoDB item per user per clock hour counts turns. The increment is
conditional, so concurrent turns can't overshoot the limit. Items expire through
the table's TTL two hours after their window starts.

The limiter is a cost control, not an access control: if DynamoDB fails, the
turn goes ahead (fail open) and the failure is logged.
"""
from __future__ import annotations

import os
import time

import botocore.exceptions
from aws_lambda_powertools import Logger

logger = Logger(service="chatbot-v2")

WINDOW_SECONDS = 3600
DEFAULT_TURNS_PER_HOUR = 100


def turns_per_hour() -> int:
    """The configured limit (CHAT_TURNS_PER_HOUR), or the default if unset or invalid."""
    try:
        value = int(os.environ.get("CHAT_TURNS_PER_HOUR", DEFAULT_TURNS_PER_HOUR))
    except ValueError:
        return DEFAULT_TURNS_PER_HOUR
    return value if value > 0 else DEFAULT_TURNS_PER_HOUR


def seconds_until_reset(now: float | None = None) -> int:
    """Seconds until the current window ends (at least 1)."""
    now = time.time() if now is None else now
    return max(1, int(WINDOW_SECONDS - (now % WINDOW_SECONDS)))


def consume_turn(table, user_id: str, limit: int, now: float | None = None) -> bool:
    """Count one turn for `user_id`. False if the user has used `limit` turns
    this hour; True otherwise, including when the count can't be checked."""
    now = time.time() if now is None else now
    window = int(now // WINDOW_SECONDS)
    try:
        table.update_item(
            Key={"pk": f"{user_id}#{window}"},
            UpdateExpression="ADD turns :one SET expires_at = if_not_exists(expires_at, :expires)",
            ConditionExpression="attribute_not_exists(turns) OR turns < :limit",
            ExpressionAttributeValues={
                ":one": 1,
                ":limit": limit,
                ":expires": (window + 2) * WINDOW_SECONDS,
            },
        )
        return True
    except botocore.exceptions.ClientError as exc:
        if exc.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            return False
        logger.exception("Chat rate limit check failed; allowing the turn")
        return True
    except Exception:
        logger.exception("Chat rate limit check failed; allowing the turn")
        return True
