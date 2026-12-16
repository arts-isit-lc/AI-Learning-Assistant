"""Handler tests: generate_presigned_url checks the caller teaches the course.

The instructor authorizer only proves "is an instructor". Without this check any
instructor could get an upload URL for another course's module and add a file
to it. These tests run the real handler with its IO boundaries stubbed.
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

# test_presigned_url.py replaces these with MagicMocks at import time, which
# would turn the decorated handler into a MagicMock. Drop any such stand-ins so
# this file imports the real modules whatever the collection order.
for _name in ("boto3", "botocore", "botocore.config", "aws_lambda_powertools"):
    if isinstance(sys.modules.get(_name), MagicMock):
        del sys.modules[_name]
sys.modules.pop("generatePreSignedURL", None)
sys.modules.setdefault("psycopg2", MagicMock())

os.environ.setdefault("BUCKET", "test-ir-bucket")
os.environ.setdefault("REGION", "ca-central-1")
os.environ.setdefault("SM_DB_CREDENTIALS", "db-secret")
os.environ.setdefault("RDS_PROXY_ENDPOINT", "proxy.local")

import generatePreSignedURL as gpu  # noqa: E402

_CTX = SimpleNamespace(
    function_name="generatePreSignedURL",
    function_version="$LATEST",
    invoked_function_arn="arn:aws:lambda:ca-central-1:123456789012:function:generatePreSignedURL",
    memory_limit_in_mb=256,
    aws_request_id="req-1",
)

_FILE_ID = "f98c4c90-c43e-41ca-b5ff-a28202b502f8"
_COURSE = "0b4f6a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b"
_MODULE = "7d6c5b4a-3e2f-4a1b-9c8d-7e6f5a4b3c2d"


def _event(**overrides):
    params = {
        "course_id": _COURSE,
        "module_id": _MODULE,
        "file_name": "Lecture_Notes",
        "file_type": "pdf",
    }
    params.update(overrides)
    return {
        "queryStringParameters": params,
        "requestContext": {"authorizer": {"email": "prof@ubc.ca"}},
    }


@pytest.fixture
def io(monkeypatch):
    ctl = SimpleNamespace(seen={}, upsert=MagicMock(return_value=_FILE_ID), s3=MagicMock())
    ctl.s3.generate_presigned_post.return_value = {
        "url": "https://test-ir-bucket.s3.ca-central-1.amazonaws.com/",
        "fields": {"key": "k", "Content-Type": "application/pdf", "policy": "p", "x-amz-signature": "s"},
    }

    def allow(conn, event, course_id, module_id=None):
        ctl.seen.update(course_id=course_id, module_id=module_id)
        return None

    monkeypatch.setattr(gpu, "DB_SECRET_NAME", "db-secret")
    monkeypatch.setattr(gpu, "RDS_PROXY_ENDPOINT", "proxy.local")
    monkeypatch.setattr(gpu, "connect_to_db", lambda: MagicMock())
    monkeypatch.setattr(gpu, "authorize_instructor", allow)
    monkeypatch.setattr(gpu, "upsert_file_record", ctl.upsert)
    monkeypatch.setattr(gpu, "update_file_record_filepath", MagicMock())
    monkeypatch.setattr(gpu, "s3", ctl.s3)
    return ctl


def test_allowed_caller_gets_an_upload_form(io):
    resp = gpu.lambda_handler(_event(), _CTX)
    assert resp["statusCode"] == 200
    body = json.loads(resp["body"])
    assert body["upload"]["url"] == "https://test-ir-bucket.s3.ca-central-1.amazonaws.com/"
    assert body["upload"]["fields"]["Content-Type"] == "application/pdf"
    assert body["file_id"] == _FILE_ID
    assert body["max_bytes"] == 200 * 1024 * 1024
    assert "presignedurl" not in body  # no uncapped PUT URL any more
    assert io.seen == {"course_id": _COURSE, "module_id": _MODULE}


def test_denied_caller_gets_403_and_no_url_or_file_row(io, monkeypatch):
    monkeypatch.setattr(gpu, "authorize_instructor", lambda *a, **k: 403)
    resp = gpu.lambda_handler(_event(), _CTX)
    assert resp["statusCode"] == 403
    io.upsert.assert_not_called()
    io.s3.generate_presigned_post.assert_not_called()


def test_missing_identity_gets_401(io, monkeypatch):
    monkeypatch.setattr(gpu, "authorize_instructor", lambda *a, **k: 401)
    assert gpu.lambda_handler(_event(), _CTX)["statusCode"] == 401
    io.s3.generate_presigned_post.assert_not_called()


def test_fails_closed_when_database_not_configured(io, monkeypatch):
    monkeypatch.setattr(gpu, "DB_SECRET_NAME", None)
    resp = gpu.lambda_handler(_event(), _CTX)
    assert resp["statusCode"] == 500
    io.upsert.assert_not_called()
    io.s3.generate_presigned_post.assert_not_called()


# ---------------------------------------------------------------------------
# Security review L4: size cap, no file-name key, canonical ids
# ---------------------------------------------------------------------------


def test_upload_policy_caps_the_size_and_pins_the_content_type(io):
    gpu.lambda_handler(_event(), _CTX)
    kwargs = io.s3.generate_presigned_post.call_args.kwargs
    assert kwargs["Bucket"] == "test-ir-bucket"
    assert kwargs["Key"] == f"courses/{_COURSE}/{_MODULE}/{_FILE_ID}.pdf"
    assert kwargs["Fields"] == {"Content-Type": "application/pdf"}
    assert ["content-length-range", 1, 200 * 1024 * 1024] in kwargs["Conditions"]
    assert {"Content-Type": "application/pdf"} in kwargs["Conditions"]
    assert kwargs["ExpiresIn"] == 300


def test_no_upload_when_the_file_row_cannot_be_written(io):
    io.upsert.side_effect = RuntimeError("db down")
    resp = gpu.lambda_handler(_event(), _CTX)
    assert resp["statusCode"] == 500
    io.s3.generate_presigned_post.assert_not_called()


def test_key_uses_the_canonical_ids(io):
    gpu.lambda_handler(_event(course_id=_COURSE.upper(), module_id="{" + _MODULE + "}"), _CTX)
    key = io.s3.generate_presigned_post.call_args.kwargs["Key"]
    assert key == f"courses/{_COURSE}/{_MODULE}/{_FILE_ID}.pdf"


@pytest.mark.parametrize("name", ["a" * 256, "notes\x00.pdf", "line\nbreak", "tab\there"])
def test_bad_file_names_are_refused(io, name):
    resp = gpu.lambda_handler(_event(file_name=name), _CTX)
    assert resp["statusCode"] == 400
    io.upsert.assert_not_called()
    io.s3.generate_presigned_post.assert_not_called()


def test_long_but_valid_file_name_is_accepted(io):
    assert gpu.lambda_handler(_event(file_name="a" * 255), _CTX)["statusCode"] == 200
