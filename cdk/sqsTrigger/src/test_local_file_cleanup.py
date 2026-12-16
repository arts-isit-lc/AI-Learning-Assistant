"""The export worker deletes its /tmp CSV after each job (security review L8).

/tmp outlives the invocation in a warm container, so without the cleanup every
export of a course's student messages stayed on the worker's disk.
"""

import json
import os
import sys

import pytest

for _name, _value in {
    "SM_DB_CREDENTIALS": "test-secret",
    "REGION": "ca-central-1",
    "CHATLOGS_BUCKET": "test-bucket",
    "RDS_PROXY_ENDPOINT": "localhost",
    "APPSYNC_API_URL": "https://example.invalid/graphql",
    "AWS_DEFAULT_REGION": "ca-central-1",
}.items():
    os.environ.setdefault(_name, _value)

sys.path.insert(0, os.path.dirname(__file__))

import main  # noqa: E402


class _Ctx:
    function_name = "sqs-trigger"
    function_version = "$LATEST"
    invoked_function_arn = "arn:aws:lambda:ca-central-1:0:function:sqs-trigger"
    memory_limit_in_mb = 512
    aws_request_id = "test-req-id"

    def get_remaining_time_in_millis(self):
        return 30000


def _event(course_id):
    body = {"course_id": course_id, "instructor_email": "prof@example.com", "request_id": "r-1"}
    return {"Records": [{"body": json.dumps(body)}]}


@pytest.fixture
def written(monkeypatch):
    """Record the CSV paths the handler writes; stub everything after the write."""
    paths = []
    real_write = main.write_to_csv

    def _write(data, course_id, instructor_email):
        path, name = real_write(data, course_id, instructor_email)
        paths.append(path)
        return path, name

    monkeypatch.setattr(main, "query_chat_logs", lambda course_id: [("u", "m", "c", "s", "hi", True, "incomplete", "t")])
    monkeypatch.setattr(main, "write_to_csv", _write)
    monkeypatch.setattr(main, "update_completion_status", lambda *a: None)
    monkeypatch.setattr(main, "invoke_event_notification", lambda *a, **k: None)
    return paths


def test_csv_removed_after_a_successful_export(monkeypatch, written):
    monkeypatch.setattr(main, "upload_to_s3", lambda *a: "s3://test-bucket/key")

    main.handler(_event("course-cleanup-ok"), _Ctx())

    assert len(written) == 1
    assert not os.path.exists(written[0])


def test_csv_removed_when_the_upload_fails(monkeypatch, written):
    def _fail(*a):
        raise RuntimeError("s3 down")

    monkeypatch.setattr(main, "upload_to_s3", _fail)

    with pytest.raises(RuntimeError):
        main.handler(_event("course-cleanup-fail"), _Ctx())

    assert len(written) == 1
    assert not os.path.exists(written[0])


def test_remove_local_file_ignores_missing_and_empty_paths(tmp_path):
    main.remove_local_file(None)
    main.remove_local_file(str(tmp_path / "never-written.csv"))
