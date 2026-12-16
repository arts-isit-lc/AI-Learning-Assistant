"""Chat chunks are addressed to the caller (AppSync per-owner delivery).

The onChatChunk subscription resolver delivers a chunk only when its
`recipient` equals the subscriber's own Cognito sub. These tests pin the
chatbot's half: every published chunk carries the recipient, the mutation
selects it (enhanced filters read the mutation's selection set), and the handler
sets it from the authorizer on every invocation so a warm environment never
reuses a previous caller's id.
"""
from __future__ import annotations

import json
import os
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

sys.modules.setdefault("psycopg2", SimpleNamespace(connect=lambda *a, **k: None))
sys.path.insert(0, os.path.dirname(__file__))

import main  # noqa: E402
import streaming  # noqa: E402


class _Client:
    def __init__(self, sink):
        self._sink = sink

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def post(self, url, headers=None, content=None, **kwargs):
        self._sink.append(json.loads(content))
        return MagicMock(status_code=200, content=b'{"data":{}}')


@pytest.fixture
def sink(monkeypatch):
    posted = []
    monkeypatch.setattr(streaming, "_signed_headers", lambda url, body: {"Authorization": "AWS4-HMAC-SHA256 x"})
    monkeypatch.setattr(streaming.httpx, "Client", lambda *a, **k: _Client(posted))
    yield posted
    streaming.set_recipient(None)


def test_chunks_carry_the_recipient(sink):
    streaming.set_recipient("user-sub-1")
    streaming.send_chunk("https://appsync", "s1", "hello")
    streaming.send_final("https://appsync", "s1", llm_output="hello")

    assert [p["variables"]["recipient"] for p in sink] == ["user-sub-1", "user-sub-1"]


def test_mutation_declares_and_selects_recipient():
    mutation = streaming._SEND_MUTATION
    assert "$recipient: String" in mutation
    assert "recipient: $recipient" in mutation
    # The selection set must include it, or the subscription filter can't see it.
    selection = mutation.split("{", 2)[2]
    assert "recipient" in selection.split()


def test_empty_recipient_is_sent_as_null(sink):
    streaming.set_recipient("")
    streaming.send_chunk("https://appsync", "s1", "hello")
    assert sink[0]["variables"]["recipient"] is None


def test_handler_sets_recipient_from_the_authorizer_on_every_invocation(monkeypatch):
    calls = []
    monkeypatch.setattr(main, "set_stream_recipient", calls.append)
    # Stop right after the recipient is set (missing params -> 400, no I/O).
    event_a = {"queryStringParameters": {}, "requestContext": {"authorizer": {"email": "a@ubc.ca", "userId": "sub-a"}}}
    event_b = {"queryStringParameters": {}, "requestContext": {"authorizer": {"email": "b@ubc.ca"}}}
    ctx = SimpleNamespace(function_name="f", function_version="1", invoked_function_arn="arn",
                          memory_limit_in_mb=128, aws_request_id="r", get_remaining_time_in_millis=lambda: 1000)

    assert main.handler(event_a, ctx)["statusCode"] == 400
    assert main.handler(event_b, ctx)["statusCode"] == 400

    # The second caller has no sub: it is reset, not left as the first caller's.
    assert calls == ["sub-a", ""]


def test_warmup_ping_does_not_touch_the_recipient(monkeypatch):
    calls = []
    monkeypatch.setattr(main, "set_stream_recipient", calls.append)
    ctx = SimpleNamespace(function_name="f", function_version="1", invoked_function_arn="arn",
                          memory_limit_in_mb=128, aws_request_id="r", get_remaining_time_in_millis=lambda: 1000)
    assert main.handler({"warmup": True}, ctx) == {"warmup": True}
    assert calls == []
