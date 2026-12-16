"""The chatbot publishes chat chunks to AppSync with SigV4 (IAM) auth.

sendChatChunk is IAM-only in the schema (@aws_iam), so an unsigned request, or
the old literal "Authorization: API_KEY" header, is refused. These tests pin
that _send signs the exact bytes it posts, and that a refused publish is logged
instead of disappearing silently.
"""
from __future__ import annotations

import json
import os
import sys
from unittest.mock import MagicMock

from botocore.credentials import Credentials

sys.path.insert(0, os.path.dirname(__file__))

import streaming  # noqa: E402

URL = "https://abc123.appsync-api.ca-central-1.amazonaws.com/graphql"
CREDS = Credentials("AKIDEXAMPLE", "secret", "session-token")


def test_signed_headers_are_sigv4_for_appsync():
    headers = streaming._signed_headers(URL, '{"query":"x"}', credentials=CREDS, region="ca-central-1")
    auth = headers["Authorization"]
    assert auth.startswith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/")
    assert "/ca-central-1/appsync/aws4_request" in auth
    assert "SignedHeaders=" in auth and "host" in auth
    assert headers["X-Amz-Security-Token"] == "session-token"
    assert "X-Amz-Date" in headers
    assert headers["Content-Type"] == "application/json"


def test_signature_depends_on_the_body():
    a = streaming._signed_headers(URL, '{"a":1}', credentials=CREDS, region="ca-central-1")
    b = streaming._signed_headers(URL, '{"a":2}', credentials=CREDS, region="ca-central-1")
    assert a["Authorization"] != b["Authorization"]


class _Client:
    def __init__(self, sink, response):
        self._sink = sink
        self._response = response

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def post(self, url, headers=None, content=None, **kwargs):
        self._sink.append({"url": url, "headers": headers, "content": content, "kwargs": kwargs})
        return self._response


def _wire(monkeypatch, response):
    sink, signed = [], []

    def fake_sign(url, body):
        signed.append(body)
        return {"Authorization": "AWS4-HMAC-SHA256 signed", "Content-Type": "application/json"}

    monkeypatch.setattr(streaming, "_signed_headers", fake_sign)
    monkeypatch.setattr(streaming.httpx, "Client", lambda *a, **k: _Client(sink, response))
    return sink, signed


def test_send_posts_exactly_the_signed_body(monkeypatch):
    sink, signed = _wire(monkeypatch, MagicMock(status_code=200, content=b'{"data":{}}'))

    streaming.send_chunk(URL, "s1", "hello")

    assert len(sink) == 1
    assert sink[0]["content"] == signed[0]  # same bytes that were signed
    assert sink[0]["headers"]["Authorization"].startswith("AWS4-HMAC-SHA256")
    assert "json" not in sink[0]["kwargs"]  # not re-serialized by httpx
    assert json.loads(sink[0]["content"])["variables"]["chunk"] == "hello"


def test_no_api_key_header_is_sent(monkeypatch):
    sink, _ = _wire(monkeypatch, MagicMock(status_code=200, content=b'{"data":{}}'))
    streaming.send_chunk(URL, "s1", "hello")
    assert sink[0]["headers"]["Authorization"] != "API_KEY"


def test_refused_publish_is_logged(monkeypatch):
    _wire(monkeypatch, MagicMock(status_code=401, content=b'{"errors":[{"errorType":"UnauthorizedException"}]}'))
    warn = MagicMock()
    monkeypatch.setattr(streaming.logger, "warning", warn)

    streaming.send_chunk(URL, "s1", "hello")

    warn.assert_called_once()
    assert warn.call_args.kwargs["extra"]["status"] == 401


def test_graphql_errors_with_200_are_logged(monkeypatch):
    _wire(monkeypatch, MagicMock(status_code=200, content=b'{"data":null,"errors":[{"message":"Not Authorized"}]}'))
    warn = MagicMock()
    monkeypatch.setattr(streaming.logger, "warning", warn)

    streaming.send_chunk(URL, "s1", "hello")

    warn.assert_called_once()


def test_signing_failure_never_interrupts_the_turn(monkeypatch):
    def boom(url, body):
        raise RuntimeError("no credentials")

    monkeypatch.setattr(streaming, "_signed_headers", boom)
    # Best-effort: must not raise.
    streaming.send_chunk(URL, "s1", "hello")
