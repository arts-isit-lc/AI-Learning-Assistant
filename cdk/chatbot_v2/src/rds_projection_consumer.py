"""SQS consumer that performs the RDS message projection off the chatbot's
critical path (#8, ASYNC_RDS_PROJECTION).

Reuses the chatbot_v2 container image (it already has psycopg2 + rds_projection)
with a different CMD. Each SQS record carries one turn's projection payload; we
replay the same writes the synchronous path would have done. Best-effort per
record: failures are logged. The DynamoDB store remains the source of truth, so
a dropped projection never loses a message — it only delays the relational
UI-history view.
"""
from __future__ import annotations

import json
import os

import boto3
import psycopg2
from aws_lambda_powertools import Logger

from rds_projection import log_engagement, persist_message_to_rds

try:
    from aws_xray_sdk.core import patch_all, xray_recorder

    xray_recorder.configure(context_missing="LOG_ERROR")
    patch_all()
except Exception as e:  # pragma: no cover - bootstrap only
    print(f"X-Ray initialization failed (non-critical): {e}")

logger = Logger(service="rds-projection-consumer", log_uncaught_exceptions=True)

REGION = os.environ.get("REGION", "ca-central-1")
DB_SECRET_ARN = os.environ.get("DB_SECRET_ARN", "")
DB_PROXY_ENDPOINT = os.environ.get("DB_PROXY_ENDPOINT", "")

_secrets_client = boto3.client("secretsmanager", region_name=REGION)
_db_connection = None


# Security review L11: verify the RDS Proxy's certificate and host name, not just
# encrypt. The proxy presents an ACM certificate that chains to Amazon Trust
# Services roots, which this system bundle (Amazon Linux 2023 Lambda image)
# includes.
RDS_PROXY_CA_BUNDLE = "/etc/pki/tls/certs/ca-bundle.crt"


def _get_db_connection():
    """Open (or reuse) a psycopg2 connection to RDS via the proxy (sslmode=verify-full)."""
    global _db_connection
    if _db_connection is None or _db_connection.closed:
        secret = json.loads(
            _secrets_client.get_secret_value(SecretId=DB_SECRET_ARN)["SecretString"]
        )
        _db_connection = psycopg2.connect(
            f"dbname={secret['dbname']} user={secret['username']} password={secret['password']} "
            f"host={DB_PROXY_ENDPOINT} port={secret['port']} sslmode=verify-full sslrootcert={RDS_PROXY_CA_BUNDLE}"
        )
    return _db_connection


def _project(payload: dict) -> None:
    """Replay one turn's RDS projection (student message + AI message + engagement)."""
    session_id = payload.get("session_id", "")
    message_content = payload.get("message_content") or ""
    llm_output = payload.get("llm_output") or ""
    blocks = payload.get("blocks")
    user_email = payload.get("user_email", "")
    course_id = payload.get("course_id", "")
    module_id = payload.get("module_id", "")
    # Turn timestamps captured by the handler. Forwarded so this (delayed) async
    # write stamps time_sent with TURN time, not consumer-processing time — the
    # fix for chat-history reordering under ASYNC_RDS_PROJECTION. Absent on
    # payloads enqueued before this change -> None -> server clock (back-compat).
    user_time_sent = payload.get("user_time_sent")
    ai_time_sent = payload.get("ai_time_sent")

    logger.append_keys(session_id=session_id, course_id=course_id)
    conn = _get_db_connection()
    if message_content:
        persist_message_to_rds(conn, session_id, message_content, student_sent=True, time_sent=user_time_sent)
        log_engagement(conn, user_email, course_id, module_id, "message creation")
    persist_message_to_rds(conn, session_id, llm_output, student_sent=False, blocks=blocks, time_sent=ai_time_sent)
    log_engagement(conn, user_email, course_id, module_id, "AI message creation")


@logger.inject_lambda_context(clear_state=True)
def handler(event, context):
    """Process a batch of SQS records, one RDS projection each.

    Per-record errors are logged and swallowed (the underlying rds_projection
    helpers are already best-effort), so one bad record never fails the batch.
    """
    # Daily EventBridge keep-warm ping (cdk/lib/warmup.ts): return before any
    # I/O so the function is never idle long enough to go Inactive.
    if event.get("warmup"):
        logger.info("Warm-up ping")
        return {"warmup": True}

    records = event.get("Records", [])
    logger.info("RDS projection batch received", extra={"record_count": len(records)})
    for record in records:
        try:
            payload = json.loads(record["body"])
        except Exception:
            logger.exception("Skipping unparseable SQS record")
            continue
        try:
            _project(payload)
        except Exception:
            logger.exception("RDS projection (async) failed for record")
    return {"batchItemFailures": []}
