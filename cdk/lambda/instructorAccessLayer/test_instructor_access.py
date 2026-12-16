"""Tests for the shared instructor course-access check (instructor_access layer).

The Python instructor Lambdas (file upload/list/delete, module S3 cleanup,
chat-log download) sit behind an authorizer that only proves "is an instructor".
This module decides whether the caller teaches the course. These tests pin the
rule: identity from the authorizer only, an active instructor enrolment, and a
module that belongs to the course (or is an unlinked draft).
"""
from __future__ import annotations

import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "python"))

import instructor_access as ia  # noqa: E402

COURSE = "11111111-1111-4111-8111-111111111111"
OTHER_COURSE = "22222222-2222-4222-8222-222222222222"
MODULE = "33333333-3333-4333-8333-333333333333"


class _FakeCursor:
    def __init__(self, conn):
        self._conn = conn

    def execute(self, sql, params=None):
        self._conn.executed.append((sql, params))
        if self._conn.raise_on_execute:
            raise RuntimeError("db down")

    def fetchone(self):
        return self._conn.results.pop(0) if self._conn.results else None

    def close(self):
        pass


class _FakeConn:
    def __init__(self, *results, raise_on_execute=False):
        self.results = list(results)
        self.executed = []
        self.rolled_back = False
        self.raise_on_execute = raise_on_execute

    def cursor(self):
        return _FakeCursor(self)

    def rollback(self):
        self.rolled_back = True


def _event(email="prof@ubc.ca", **query):
    event = {"queryStringParameters": query}
    if email is not None:
        event["requestContext"] = {"authorizer": {"email": email}}
    return event


# --- caller_email ------------------------------------------------------------


def test_caller_email_comes_from_the_authorizer():
    assert ia.caller_email(_event("prof@ubc.ca")) == "prof@ubc.ca"


def test_caller_email_is_lower_case():
    # Security review L9: emails compare in lower case everywhere.
    assert ia.caller_email(_event(" Prof@UBC.ca ")) == "prof@ubc.ca"


def test_caller_email_ignores_query_string():
    event = {"queryStringParameters": {"email": "victim@ubc.ca", "instructor_email": "victim@ubc.ca"}}
    assert ia.caller_email(event) == ""


def test_caller_email_tolerates_missing_context():
    assert ia.caller_email({}) == ""
    assert ia.caller_email(None) == ""
    assert ia.caller_email({"requestContext": None}) == ""


# --- instructor_has_course_access -------------------------------------------


def test_course_access_granted_when_enrolment_row_found():
    conn = _FakeConn((1,))
    assert ia.instructor_has_course_access(conn, "prof@ubc.ca", COURSE) is True
    sql, params = conn.executed[0]
    assert params == ("prof@ubc.ca", COURSE)
    # The same rule as instructorFunction.js: instructor enrolment, toggle honoured.
    assert "enrolment_type = 'instructor'" in sql
    assert "access_enabled IS NOT FALSE" in sql


def test_course_access_denied_when_no_row():
    assert ia.instructor_has_course_access(_FakeConn(None), "prof@ubc.ca", COURSE) is False


def test_course_access_denied_without_email_or_with_bad_uuid_and_no_query():
    conn = _FakeConn((1,))
    assert ia.instructor_has_course_access(conn, "", COURSE) is False
    assert ia.instructor_has_course_access(conn, "prof@ubc.ca", "not-a-uuid") is False
    assert ia.instructor_has_course_access(conn, "prof@ubc.ca", "x'; DROP TABLE x;--") is False
    assert conn.executed == []


def test_course_id_is_canonicalised_before_querying():
    conn = _FakeConn((1,))
    assert ia.instructor_has_course_access(conn, "prof@ubc.ca", COURSE.upper()) is True
    assert conn.executed[0][1] == ("prof@ubc.ca", COURSE)


def test_db_error_rolls_back_and_propagates():
    conn = _FakeConn(raise_on_execute=True)
    with pytest.raises(RuntimeError):
        ia.instructor_has_course_access(conn, "prof@ubc.ca", COURSE)
    assert conn.rolled_back is True


# --- module_in_course ---------------------------------------------------------


def test_module_in_its_own_course():
    assert ia.module_in_course(_FakeConn((False, COURSE)), MODULE, COURSE) is True


def test_module_of_another_course_is_rejected():
    assert ia.module_in_course(_FakeConn((False, OTHER_COURSE)), MODULE, COURSE) is False


def test_draft_module_is_accepted():
    # Drafts (concept_id IS NULL) have no course link until finalized.
    assert ia.module_in_course(_FakeConn((True, None)), MODULE, COURSE) is True


def test_unknown_module_is_rejected():
    assert ia.module_in_course(_FakeConn(None), MODULE, COURSE) is False


def test_module_course_comparison_ignores_case():
    assert ia.module_in_course(_FakeConn((False, COURSE.upper())), MODULE, COURSE) is True


def test_malformed_module_id_is_rejected_without_querying():
    conn = _FakeConn((True, None))
    assert ia.module_in_course(conn, "../other", COURSE) is False
    assert conn.executed == []


# --- authorize_instructor -----------------------------------------------------


def test_authorize_allows_course_only():
    assert ia.authorize_instructor(_FakeConn((1,)), _event(), COURSE) is None


def test_authorize_allows_course_and_module():
    conn = _FakeConn((1,), (False, COURSE))
    assert ia.authorize_instructor(conn, _event(), COURSE, MODULE) is None


def test_authorize_401_without_authorizer_identity():
    conn = _FakeConn((1,))
    assert ia.authorize_instructor(conn, _event(None), COURSE) == 401
    assert conn.executed == []


def test_authorize_403_when_not_teaching_the_course():
    assert ia.authorize_instructor(_FakeConn(None), _event(), COURSE, MODULE) == 403


def test_authorize_403_when_module_belongs_to_another_course():
    conn = _FakeConn((1,), (False, OTHER_COURSE))
    assert ia.authorize_instructor(conn, _event(), COURSE, MODULE) == 403


def test_denied_response_shape():
    resp = ia.denied_response(403)
    assert resp["statusCode"] == 403
    assert resp["headers"]["Access-Control-Allow-Origin"] == "*"
    assert "error" in json.loads(resp["body"])
    assert json.loads(ia.denied_response(401)["body"]) == {"error": "Unauthorized"}
