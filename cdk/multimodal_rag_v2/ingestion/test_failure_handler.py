"""Tests for the pipeline failure handler (ingestion crashes and enrichment dead letters)."""

from __future__ import annotations

import json
import os
from typing import Any
from unittest.mock import MagicMock

import pytest

os.environ.setdefault("AWS_DEFAULT_REGION", "ca-central-1")

from . import failure_handler  # noqa: E402


class _Ctx:
    function_name = "ragIngestionFailureFunction"
    function_version = "$LATEST"
    invoked_function_arn = "arn:aws:lambda:ca-central-1:0:function:ragIngestionFailureFunction"
    memory_limit_in_mb = 256
    aws_request_id = "failure-req-1"


def _failure_record(*keys: str, error_type: str = "Runtime.OutOfMemory") -> dict[str, Any]:
    """The invocation record Lambda sends to an async on-failure destination."""
    return {
        "version": "1.0",
        "timestamp": "2026-11-24T20:53:50.781Z",
        "requestContext": {
            "requestId": "d42e27b9-efe6-4106-b757-77d7087efab5",
            "functionArn": "arn:aws:lambda:ca-central-1:0:function:ragIngestionFunction:$LATEST",
            "condition": "RetriesExhausted",
            "approximateInvokeCount": 3,
        },
        "requestPayload": {
            "Records": [
                {"s3": {"bucket": {"name": "ir-bucket"}, "object": {"key": key, "size": 140804965}}}
                for key in keys
            ]
        },
        "responseContext": {"statusCode": 200, "executedVersion": "$LATEST", "functionError": "Unhandled"},
        "responsePayload": {"errorType": error_type, "errorMessage": "Runtime exited with error: signal: killed"},
    }


@pytest.fixture
def status(monkeypatch: pytest.MonkeyPatch) -> MagicMock:
    mock = MagicMock()
    monkeypatch.setattr(failure_handler, "mark_failed", mock)
    return mock


def test_marks_the_file_failed(status: MagicMock) -> None:
    event = _failure_record("courses/c1/m1/59df474a-7c4f-4bd8-86ae-6f3861c4a7d8.pdf")

    result = failure_handler.handler(event, _Ctx())

    status.assert_called_once_with(
        "59df474a-7c4f-4bd8-86ae-6f3861c4a7d8", failure_handler.OUT_OF_MEMORY_REASON
    )
    assert result == {"marked_failed": ["59df474a-7c4f-4bd8-86ae-6f3861c4a7d8"]}


def test_url_encoded_key_is_decoded(status: MagicMock) -> None:
    failure_handler.handler(_failure_record("courses/c1/m1/my+file%20v2.pdf"), _Ctx())

    assert status.call_args.args[0] == "my file v2"


def test_every_record_is_marked(status: MagicMock) -> None:
    failure_handler.handler(_failure_record("courses/c/m/a.pdf", "courses/c/m/b.docx"), _Ctx())

    assert [c.args[0] for c in status.call_args_list] == ["a", "b"]


def test_timeout_record_without_response_payload(status: MagicMock) -> None:
    event = _failure_record("courses/c/m/a.pdf")
    event["responsePayload"] = None

    failure_handler.handler(event, _Ctx())

    status.assert_called_once_with("a", failure_handler.CRASH_REASON)


@pytest.mark.parametrize(
    ("error_type", "error_message", "reason"),
    [
        ("Sandbox.Timedout", "Task timed out after 900.00 seconds", "TIMEOUT_REASON"),
        (None, "2026-12-15T21:05:02Z Task timed out after 300.00 seconds", "TIMEOUT_REASON"),
        ("Runtime.OutOfMemory", "Runtime exited with error: signal: killed", "OUT_OF_MEMORY_REASON"),
        ("Runtime.ExitError", "Runtime exited with error: exit status 1", "CRASH_REASON"),
    ],
)
def test_reason_follows_the_crash(status: MagicMock, error_type, error_message, reason) -> None:
    event = _failure_record("courses/c/m/a.pdf")
    event["responsePayload"] = {"errorType": error_type, "errorMessage": error_message}

    failure_handler.handler(event, _Ctx())

    status.assert_called_once_with("a", getattr(failure_handler, reason))


def test_unexpected_key_is_skipped(status: MagicMock) -> None:
    result = failure_handler.handler(_failure_record("uploads/a.pdf"), _Ctx())

    status.assert_not_called()
    assert result == {"marked_failed": []}


def test_record_without_s3_records(status: MagicMock) -> None:
    result = failure_handler.handler({"requestContext": {"condition": "EventAgeExceeded"}}, _Ctx())

    status.assert_not_called()
    assert result == {"marked_failed": []}


def test_warmup_returns_before_any_status_write(status: MagicMock) -> None:
    assert failure_handler.handler({"warmup": True}, _Ctx()) == {"warmup": True}
    status.assert_not_called()


# ---------------------------------------------------------------------------
# Enrichment dead letters (CLAUDE_HISTORY.md, 2026-12-15)
# ---------------------------------------------------------------------------


def _dlq_event(*bodies: str) -> dict[str, Any]:
    """The SQS event Lambda sends from the enrichment DLQ."""
    return {
        "Records": [
            {
                "messageId": f"msg-{i}",
                "eventSource": "aws:sqs",
                "eventSourceARN": "arn:aws:sqs:ca-central-1:0:Test-MultimodalRagStack-enrichmentDlq",
                "body": body,
                "attributes": {"ApproximateReceiveCount": "1"},
            }
            for i, body in enumerate(bodies)
        ]
    }


def _enrichment_message(file_id: str) -> str:
    return json.dumps({"course_id": "c", "module_id": "m", "file_id": file_id, "ir_version": "ir-v1"})


def test_enrichment_dead_letter_marks_the_file_failed_unless_complete(status: MagicMock) -> None:
    result = failure_handler.handler(_dlq_event(_enrichment_message("f1")), _Ctx())

    status.assert_called_once_with("f1", failure_handler.ENRICHMENT_REASON, unless_complete=True)
    assert result == {"batchItemFailures": []}


def test_every_dead_letter_is_marked(status: MagicMock) -> None:
    failure_handler.handler(_dlq_event(_enrichment_message("f1"), _enrichment_message("f2")), _Ctx())

    assert [c.args[0] for c in status.call_args_list] == ["f1", "f2"]


@pytest.mark.parametrize("body", ["not json", "{}", '"a string"', ""])
def test_malformed_dead_letter_is_consumed_without_a_write(status: MagicMock, body: str) -> None:
    # Retrying can't fix it, so it isn't reported as a batch item failure.
    result = failure_handler.handler(_dlq_event(body), _Ctx())

    status.assert_not_called()
    assert result == {"batchItemFailures": []}
