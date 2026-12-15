"""Marks a file 'failed', with a reason, when the pipeline gives up on it.

Two triggers (cdk/lib/multimodal-rag-stack.ts):

- Ingestion: the ingestion function's async on-failure destination. Lambda
  invokes it with the invocation record once the S3-triggered event has failed
  (no retries since 2026-12-15) or aged out. Without it, a crash the handler
  can't catch (out of memory, timeout) left the file at 'ingesting', and the
  instructor UI showed "Timed out" (CLAUDE_HISTORY.md, 2026-11-24).
- Enrichment: the enrichment dead-letter queue. A message lands there after 3
  failed enrichment attempts, caught errors and crashes alike. Without this
  consumer the file stayed at 'enriching' forever (CLAUDE_HISTORY.md,
  2026-12-15). The DLQ's alarm counts messages received, because this consumer
  empties the queue within seconds.

The function keeps its ingestion-era name: renaming would replace it and its
alarms.

Event shapes:
    Ingestion invocation record:
        {"requestContext": {"requestId", "condition", "approximateInvokeCount", ...},
         "requestPayload": <the original S3 event>,
         "responseContext": {...},
         "responsePayload": {"errorType", "errorMessage", ...}}
    Enrichment DLQ (SQS):
        {"Records": [{"eventSource": "aws:sqs", "messageId": ...,
                      "body": '{"course_id", "module_id", "file_id", "ir_version"}'}]}
"""

from __future__ import annotations

import json
import urllib.parse
from typing import Any

from aws_lambda_powertools import Logger

from ..persistence.processing_status import mark_failed
from .s3_key import parse_s3_key

logger = Logger(service="multimodal-rag-ingestion-failure")

# Instructor-facing reasons, shown under "Processing failed" in the wizard.
TIMEOUT_REASON = (
    "Reading this file took longer than processing allows. "
    "Split it into smaller files and upload them separately."
)
OUT_OF_MEMORY_REASON = (
    "This file needs more memory than processing allows. "
    "Split it into smaller files, or use fewer large images."
)
CRASH_REASON = "Processing stopped unexpectedly. Try uploading the file again."
ENRICHMENT_REASON = (
    "Analyzing this file failed after several attempts. Try uploading it again; "
    "if it keeps failing, split it into smaller files."
)


@logger.inject_lambda_context(clear_state=True)
def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    # Daily EventBridge keep-warm ping (cdk/lib/warmup.ts).
    if event.get("warmup"):
        logger.info("Warm-up ping")
        return {"warmup": True}

    records = event.get("Records") or []
    if records and all(r.get("eventSource") == "aws:sqs" for r in records):
        return _handle_enrichment_dead_letters(records)
    return _handle_ingestion_failure(event)


def _handle_ingestion_failure(event: dict[str, Any]) -> dict[str, Any]:
    request_context = event.get("requestContext") or {}
    response = event.get("responsePayload")
    failure = {
        "ingestion_request_id": request_context.get("requestId"),
        "condition": request_context.get("condition"),
        "invoke_count": request_context.get("approximateInvokeCount"),
        "error_type": response.get("errorType") if isinstance(response, dict) else None,
        "error_message": response.get("errorMessage") if isinstance(response, dict) else None,
    }
    reason = _ingestion_reason(failure["error_type"], failure["error_message"])

    records = (event.get("requestPayload") or {}).get("Records") or []
    if not records:
        logger.warning("Ingestion failure record has no S3 records", extra=failure)

    marked: list[str] = []
    for record in records:
        raw_key = record.get("s3", {}).get("object", {}).get("key", "")
        key = urllib.parse.unquote_plus(raw_key)
        try:
            file_id = parse_s3_key(key)["file_id"]
        except ValueError:
            logger.warning("Failed ingestion event has an unexpected S3 key", extra={**failure, "s3_key": key})
            continue

        logger.error("Ingestion gave up on file; marking it failed", extra={**failure, "s3_key": key, "file_id": file_id})
        mark_failed(file_id, reason)
        marked.append(file_id)

    return {"marked_failed": marked}


def _ingestion_reason(error_type: str | None, error_message: str | None) -> str:
    """Map Lambda's crash report to a reason the instructor can act on."""
    text = f"{error_type or ''} {error_message or ''}".lower()
    if "timed out" in text or "timedout" in text:
        return TIMEOUT_REASON
    if "outofmemory" in text or "out of memory" in text:
        return OUT_OF_MEMORY_REASON
    return CRASH_REASON


def _handle_enrichment_dead_letters(records: list[dict[str, Any]]) -> dict[str, Any]:
    marked: list[str] = []
    for record in records:
        message_id = record.get("messageId")
        try:
            body = json.loads(record.get("body") or "")
            file_id = body["file_id"]
        except (ValueError, KeyError, TypeError):
            # Retrying can't fix a malformed message, so it's consumed.
            logger.warning(
                "Enrichment dead-letter message has no file_id",
                extra={"message_id": message_id, "body": (record.get("body") or "")[:200]},
            )
            continue

        logger.error(
            "Enrichment gave up on file; marking it failed",
            extra={
                "file_id": file_id,
                "course_id": body.get("course_id"),
                "module_id": body.get("module_id"),
                "message_id": message_id,
            },
        )
        # unless_complete: a crash right after enrichment wrote 'complete' can
        # still exhaust the retries; that file is fine.
        mark_failed(file_id, ENRICHMENT_REASON, unless_complete=True)
        marked.append(file_id)

    logger.info("Enrichment dead letters processed", extra={"marked_failed": marked})
    # Every message is consumed: mark_failed is best-effort and never raises.
    return {"batchItemFailures": []}
