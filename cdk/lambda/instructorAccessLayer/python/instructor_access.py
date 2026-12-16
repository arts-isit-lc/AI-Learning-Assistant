"""Course-level authorization for the Python instructor Lambdas.

These Lambdas sit behind the instructor API Gateway authorizer, which only proves
the caller is in the instructor (or admin) group. It does not prove they teach
the course in the request. instructorFunction.js checks that centrally for its
routes. This module applies the same rule to the routes served by separate
Lambdas: file upload, listing and deletion, module S3 cleanup, and chat-log
download.

The rule matches instructorFunction.js:
  - The caller is the email the authorizer proved
    (event.requestContext.authorizer.email), never a request parameter.
  - The caller must hold an ACTIVE instructor enrolment in the course
    (enrolment_type = 'instructor' AND access_enabled IS NOT FALSE), so the admin
    access toggle is honoured.
  - A module must belong to that course. A draft module (concept_id IS NULL) has
    no course link until it is finalized, so it is accepted, as
    instructorHasModuleAccess does. Drafts carry unguessable server-generated ids
    and reserve_module already checked the course.

Shipped as a Lambda layer (python/ is on sys.path at /opt/python) so every
Python instructor Lambda runs one implementation.
"""
from __future__ import annotations

import json
import uuid

_COURSE_ACCESS_SQL = """
    SELECT 1
    FROM "Enrolments" e
    JOIN "Users" u ON u.user_id = e.user_id
    WHERE u.user_email = %s
      AND e.course_id = %s
      AND e.enrolment_type = 'instructor'
      AND e.access_enabled IS NOT FALSE
    LIMIT 1
"""

_MODULE_COURSE_SQL = """
    SELECT cm.concept_id IS NULL AS is_draft, cc.course_id
    FROM "Course_Modules" cm
    LEFT JOIN "Course_Concepts" cc ON cc.concept_id = cm.concept_id
    WHERE cm.module_id = %s
    LIMIT 1
"""

_CORS_HEADERS = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "*",
}


def caller_email(event) -> str:
    """The email the API Gateway authorizer proved, lower-cased, or "" if absent.

    Emails compare in lower case everywhere (security review L9); the
    authorizers already lower-case it, and this keeps the layer safe on its own.
    """
    request_context = (event or {}).get("requestContext") or {}
    authorizer = request_context.get("authorizer") or {}
    return (authorizer.get("email") or "").strip().lower()


def _canonical_uuid(value) -> str | None:
    """Lower-case canonical form of a UUID string, or None if it isn't one.

    Every id these checks take is a uuid column. Rejecting malformed values here
    avoids a Postgres cast error (which would abort the transaction) and makes
    the comparison in module_in_course case-insensitive.
    """
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        return None


def _fetchone(conn, sql, params):
    cur = conn.cursor()
    try:
        cur.execute(sql, params)
        return cur.fetchone()
    except Exception:
        # A failed statement aborts the transaction; reset it so the warm
        # connection stays usable for the next invocation.
        conn.rollback()
        raise
    finally:
        cur.close()


def instructor_has_course_access(conn, email, course_id) -> bool:
    """True iff `email` holds an active instructor enrolment in `course_id`."""
    course = _canonical_uuid(course_id)
    if not email or course is None:
        return False
    return _fetchone(conn, _COURSE_ACCESS_SQL, (email, course)) is not None


def module_in_course(conn, module_id, course_id) -> bool:
    """True iff `module_id` belongs to `course_id`, or is an unlinked draft."""
    module = _canonical_uuid(module_id)
    course = _canonical_uuid(course_id)
    if module is None or course is None:
        return False
    row = _fetchone(conn, _MODULE_COURSE_SQL, (module,))
    if row is None:
        return False
    is_draft, module_course = row
    if is_draft:
        return True
    return module_course is not None and _canonical_uuid(module_course) == course


def authorize_instructor(conn, event, course_id, module_id=None) -> int | None:
    """Return None if the caller may act on the course (and module), else an
    HTTP status: 401 when the authorizer supplied no identity, 403 otherwise."""
    email = caller_email(event)
    if not email:
        return 401
    if not instructor_has_course_access(conn, email, course_id):
        return 403
    if module_id is not None and not module_in_course(conn, module_id, course_id):
        return 403
    return None


def denied_response(status: int) -> dict:
    """API Gateway proxy response for a refused request."""
    message = "Unauthorized" if status == 401 else "Forbidden: you do not have access to this course"
    return {"statusCode": status, "headers": dict(_CORS_HEADERS), "body": json.dumps({"error": message})}
