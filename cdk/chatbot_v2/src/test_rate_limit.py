"""Per-user chat turn limit (security review M3)."""
from __future__ import annotations

import json
from unittest.mock import MagicMock

import botocore.exceptions
import pytest

import main
import rate_limit
from test_handler_integration import _Ctx, _event, wire  # noqa: F401  (pytest fixture)


def _client_error(code):
    return botocore.exceptions.ClientError({"Error": {"Code": code, "Message": code}}, "UpdateItem")


# ---------------------------------------------------------------------------
# consume_turn
# ---------------------------------------------------------------------------


def test_counts_a_turn_in_the_current_hour_window():
    table = MagicMock()
    assert rate_limit.consume_turn(table, "sub-1", 100, now=7200 + 59) is True

    kwargs = table.update_item.call_args.kwargs
    assert kwargs["Key"] == {"pk": "sub-1#2"}
    assert kwargs["ExpressionAttributeValues"] == {":one": 1, ":limit": 100, ":expires": 4 * 3600}
    assert "turns < :limit" in kwargs["ConditionExpression"]


def test_refuses_when_the_hour_is_used_up():
    table = MagicMock()
    table.update_item.side_effect = _client_error("ConditionalCheckFailedException")
    assert rate_limit.consume_turn(table, "sub-1", 100) is False


@pytest.mark.parametrize("error", [_client_error("ProvisionedThroughputExceededException"), RuntimeError("down")])
def test_fails_open_when_the_count_cannot_be_checked(error):
    table = MagicMock()
    table.update_item.side_effect = error
    assert rate_limit.consume_turn(table, "sub-1", 100) is True


@pytest.mark.parametrize("raw, expected", [(None, 100), ("40", 40), ("0", 100), ("-5", 100), ("lots", 100)])
def test_turns_per_hour_reads_the_environment(monkeypatch, raw, expected):
    if raw is None:
        monkeypatch.delenv("CHAT_TURNS_PER_HOUR", raising=False)
    else:
        monkeypatch.setenv("CHAT_TURNS_PER_HOUR", raw)
    assert rate_limit.turns_per_hour() == expected


def test_seconds_until_reset():
    assert rate_limit.seconds_until_reset(now=3600) == 3600
    assert rate_limit.seconds_until_reset(now=3600 + 3599.5) == 1


# ---------------------------------------------------------------------------
# Handler
# ---------------------------------------------------------------------------


def _event_with_sub():
    event = _event()
    event["requestContext"]["authorizer"]["userId"] = "sub-1"
    return event


@pytest.fixture
def limiter(wire, monkeypatch):
    table = MagicMock()
    monkeypatch.setattr(main, "CHAT_RATE_LIMIT_TABLE", "rate-table")
    monkeypatch.setattr(main._dynamodb_resource, "Table", lambda name: table)
    return table


def test_over_the_limit_returns_429_before_any_model_call(wire, limiter):
    limiter.update_item.side_effect = _client_error("ConditionalCheckFailedException")

    resp = main.handler(_event_with_sub(), _Ctx())

    assert resp["statusCode"] == 429
    body = json.loads(resp["body"])
    assert body["error"] == "rate_limited"
    assert 1 <= body["retry_after_seconds"] <= 3600
    assert resp["headers"]["Retry-After"] == str(body["retry_after_seconds"])
    wire.evaluate.assert_not_called()
    wire.stream.assert_not_called()
    wire.persist_state.assert_not_called()


def test_under_the_limit_counts_the_caller_and_answers(wire, limiter):
    resp = main.handler(_event_with_sub(), _Ctx())

    assert resp["statusCode"] == 200
    assert limiter.update_item.call_args.kwargs["Key"]["pk"].startswith("sub-1#")


def test_a_refused_caller_does_not_spend_a_turn(wire, limiter):
    wire.access.return_value = False

    resp = main.handler(_event_with_sub(), _Ctx())

    assert resp["statusCode"] == 403
    limiter.update_item.assert_not_called()
