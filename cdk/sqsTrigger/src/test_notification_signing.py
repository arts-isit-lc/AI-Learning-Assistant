"""The export worker publishes its completion notification with SigV4 (IAM).

sendNotification is IAM-only in the schema (@aws_iam), so the old literal
"Authorization: API_KEY" header is refused. These tests pin that the worker
signs the exact bytes it posts.
"""
import json
import os
import sys
from types import SimpleNamespace

from botocore.credentials import Credentials

os.environ.setdefault("SM_DB_CREDENTIALS", "test-secret")
os.environ.setdefault("REGION", "ca-central-1")
os.environ.setdefault("CHATLOGS_BUCKET", "test-bucket")
os.environ.setdefault("RDS_PROXY_ENDPOINT", "proxy.local")
os.environ.setdefault("APPSYNC_API_URL", "https://appsync.local/graphql")

sys.modules.setdefault("psycopg2", SimpleNamespace(connect=lambda *a, **k: None))
sys.modules.setdefault("httpx", SimpleNamespace(Client=lambda *a, **k: None))
sys.modules.setdefault("boto3", SimpleNamespace(client=lambda *a, **k: SimpleNamespace()))
sys.path.insert(0, os.path.dirname(__file__))

import main  # noqa: E402


def test_signed_headers_are_sigv4_for_appsync():
    creds = Credentials("AKIDEXAMPLE", "secret", "session-token")
    headers = main._signed_headers(
        "https://abc.appsync-api.ca-central-1.amazonaws.com/graphql", '{"query":"x"}', credentials=creds
    )
    assert headers["Authorization"].startswith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/")
    assert "/appsync/aws4_request" in headers["Authorization"]
    assert headers["X-Amz-Security-Token"] == "session-token"


class _Client:
    def __init__(self, sink):
        self._sink = sink

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def post(self, url, headers=None, content=None, **kwargs):
        self._sink.append({"url": url, "headers": headers, "content": content, "kwargs": kwargs})
        return SimpleNamespace(status_code=200, json=lambda: {"data": {"sendNotification": {}}})


def test_notification_posts_exactly_the_signed_body(monkeypatch):
    sink, signed = [], []

    def fake_sign(url, body):
        signed.append(body)
        return {"Authorization": "AWS4-HMAC-SHA256 signed", "Content-Type": "application/json"}

    monkeypatch.setattr(main, "_signed_headers", fake_sign)
    monkeypatch.setattr(main, "httpx", SimpleNamespace(Client=lambda *a, **k: _Client(sink)))
    monkeypatch.setattr(main.time, "sleep", lambda s: None)

    main.invoke_event_notification("req-1", message="done")

    assert len(sink) == 1
    assert sink[0]["content"] == signed[0]
    assert sink[0]["headers"]["Authorization"] != "API_KEY"
    assert "json" not in sink[0]["kwargs"]
    assert json.loads(sink[0]["content"])["variables"] == {"message": "done", "request_id": "req-1"}
