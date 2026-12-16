"""Handler tests: fetch_chatlogs only serves the caller's own exports for a course
they currently teach.

Chat-log exports hold every student message in a course. Before this check any
instructor could read another course's exports by passing its course_id and the
exporting instructor's email. These tests run the real handler with S3 and the
database stubbed.
"""
from __future__ import annotations

import json
import os
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

_HERE = os.path.dirname(__file__)
sys.path.insert(0, _HERE)
sys.path.insert(0, os.path.join(_HERE, "..", "instructorAccessLayer", "python"))
sys.modules.setdefault("psycopg2", MagicMock())

os.environ.setdefault("REGION", "ca-central-1")
os.environ.setdefault("BUCKET", "test-chatlogs-bucket")
os.environ.setdefault("SM_DB_CREDENTIALS", "db-secret")
os.environ.setdefault("RDS_PROXY_ENDPOINT", "proxy.local")

import getChatLogsFunction as gcl  # noqa: E402

_CTX = SimpleNamespace(
    function_name="getChatLogsFunction",
    function_version="$LATEST",
    invoked_function_arn="arn:aws:lambda:ca-central-1:123456789012:function:getChatLogsFunction",
    memory_limit_in_mb=128,
    aws_request_id="req-1",
)


def _event(instructor_email="prof@ubc.ca", caller="prof@ubc.ca", course_id="c1"):
    event = {"queryStringParameters": {"course_id": course_id, "instructor_email": instructor_email}}
    if caller is not None:
        event["requestContext"] = {"authorizer": {"email": caller}}
    return event


@pytest.fixture
def io(monkeypatch):
    ctl = SimpleNamespace(listed=[], authorized=[])

    def list_files(bucket, prefix):
        ctl.listed.append(prefix)
        return ["2026-12-15 10:00:00.csv"]

    def allow(conn, event, course_id, module_id=None):
        ctl.authorized.append(course_id)
        return None

    monkeypatch.setattr(gcl, "connect_to_db", lambda: MagicMock())
    monkeypatch.setattr(gcl, "authorize_instructor", allow)
    monkeypatch.setattr(gcl, "list_files_in_s3_prefix", list_files)
    monkeypatch.setattr(gcl, "generate_presigned_url", lambda bucket, key: f"https://signed/{key}")
    return ctl


def test_own_exports_for_a_taught_course_are_listed(io):
    resp = gcl.lambda_handler(_event(), _CTX)
    assert resp["statusCode"] == 200
    assert io.authorized == ["c1"]
    assert io.listed == ["c1/prof@ubc.ca/"]
    urls = json.loads(resp["body"])["log_files"]
    assert urls == {"2026-12-15 10:00:00.csv": "https://signed/c1/prof@ubc.ca/2026-12-15 10:00:00.csv"}


def test_another_instructors_exports_are_refused(io):
    resp = gcl.lambda_handler(_event(instructor_email="other@ubc.ca"), _CTX)
    assert resp["statusCode"] == 403
    assert io.listed == []


def test_caller_who_no_longer_teaches_the_course_is_refused(io, monkeypatch):
    monkeypatch.setattr(gcl, "authorize_instructor", lambda *a, **k: 403)
    resp = gcl.lambda_handler(_event(), _CTX)
    assert resp["statusCode"] == 403
    assert io.listed == []


def test_missing_authorizer_identity_is_refused(io, monkeypatch):
    # Use the real check: with no authorizer email it refuses before any query.
    import instructor_access

    monkeypatch.setattr(gcl, "authorize_instructor", instructor_access.authorize_instructor)
    resp = gcl.lambda_handler(_event(caller=None), _CTX)
    assert resp["statusCode"] == 401
    assert io.listed == []


def test_access_check_failure_returns_500(io, monkeypatch):
    def boom():
        raise RuntimeError("db down")

    monkeypatch.setattr(gcl, "connect_to_db", boom)
    assert gcl.lambda_handler(_event(), _CTX)["statusCode"] == 500
    assert io.listed == []


def test_query_email_differing_only_in_case_is_the_callers(io):
    # Security review L9: emails compare in lower case; the prefix uses the
    # authorizer's (lower-case) email.
    resp = gcl.lambda_handler(_event(instructor_email="Prof@UBC.ca", caller="Prof@UBC.ca"), _CTX)
    assert resp["statusCode"] == 200
    assert io.listed == ["c1/prof@ubc.ca/"]
