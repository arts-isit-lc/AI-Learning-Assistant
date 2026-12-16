"""Best-effort writer for ``Module_Files.processing_status``.

Surfaces the file's current pipeline stage to the instructor UI, which polls
``instructor/file_processing_statuses`` every few seconds. Shared by the
ingestion and enrichment handlers so a file visibly progresses
``pending -> ingesting -> enriching -> complete`` instead of sitting on a single
"processing" state for the whole run.

Best-effort by design: a status write must never fail or slow the pipeline, so
DB/config errors are logged and swallowed. ``psycopg2`` is imported lazily (as in
the handlers) so this module stays importable where the driver isn't installed
(local/test), and ``boto3`` is module-level so tests can patch it.
"""

from __future__ import annotations

import json
import os

import boto3
from aws_lambda_powertools import Logger

logger = Logger(service="multimodal-rag-status")


# Security review L11: verify the RDS Proxy's certificate and host name, not just
# encrypt. The proxy presents an ACM certificate that chains to Amazon Trust
# Services roots, which this system bundle (Amazon Linux 2023 Lambda image)
# includes.
RDS_PROXY_CA_BUNDLE = "/etc/pki/tls/certs/ca-bundle.crt"


def set_processing_status(file_id: str, status: str) -> None:
    """Update ``Module_Files.processing_status`` for a single file (best-effort).

    Matches on the canonical ``Module_Files.file_id`` UUID (the primary key), the
    same key the enrichment completion writer uses.

    Args:
        file_id: Canonical ``Module_Files.file_id`` UUID.
        status: New ``processing_status`` value (e.g. ``"ingesting"``,
            ``"enriching"``).
    """
    _update(
        'UPDATE "Module_Files" SET processing_status = %s WHERE file_id = %s',
        (status, file_id),
        {"file_id": file_id, "status": status},
    )


def mark_failed(file_id: str, reason: str, *, unless_complete: bool = False) -> None:
    """Mark a file 'failed' and record why, for the instructor (best-effort).

    The reason is stored in ``Module_Files.processing_error``. The status API
    returns it for failed files, and the upload wizard shows it under
    "Processing failed". (Not in ``metadata``: that column is TEXT in live
    databases and may hold plain text, so JSON operators fail on it;
    CLAUDE_HISTORY.md, 2026-12-15.)

    Args:
        file_id: Canonical ``Module_Files.file_id`` UUID.
        reason: One or two plain sentences the instructor can act on. Never a
            stack trace or an S3 key.
        unless_complete: Leave a 'complete' file alone. Enrichment can crash
            after writing 'complete' (a timeout right after the final write),
            and its dead-letter message must not turn a finished file into a
            failed one.
    """
    sql = (
        'UPDATE "Module_Files" SET processing_status = %s, processing_error = %s '
        "WHERE file_id = %s"
    )
    if unless_complete:
        sql += " AND processing_status IS DISTINCT FROM 'complete'"
    _update(
        sql,
        ("failed", reason, file_id),
        {"file_id": file_id, "status": "failed", "reason": reason, "unless_complete": unless_complete},
    )


def _update(sql: str, params: tuple, log_extra: dict) -> None:
    """Run one ``Module_Files`` UPDATE through the RDS Proxy (best-effort)."""
    db_proxy_endpoint = os.environ.get("DB_PROXY_ENDPOINT", "")
    db_secret_arn = os.environ.get("DB_SECRET_ARN", "")

    if not db_proxy_endpoint or not db_secret_arn:
        logger.warning(
            "Cannot update processing_status: DB not configured",
            extra=log_extra,
        )
        return

    import psycopg2

    try:
        secrets_client = boto3.client("secretsmanager")
        secret = json.loads(
            secrets_client.get_secret_value(SecretId=db_secret_arn)["SecretString"]
        )
        conn = psycopg2.connect(
            dbname=secret["dbname"],
            user=secret["username"],
            password=secret["password"],
            host=db_proxy_endpoint,
            port=secret["port"],
            sslmode="verify-full",
            sslrootcert=RDS_PROXY_CA_BUNDLE,
        )
        cur = conn.cursor()
        cur.execute(sql, params)
        conn.commit()
        updated = cur.rowcount
        cur.close()
        conn.close()
        if updated:
            logger.info(
                "processing_status updated",
                extra={**log_extra, "rows_updated": updated},
            )
        else:
            # A zero-row update means file_id matched no Module_Files row (or,
            # with unless_complete, the file had already completed) — surfaced
            # as a warning so a stuck stage isn't silently lost.
            logger.warning(
                "processing_status update matched no rows",
                extra=log_extra,
            )
    except Exception:
        logger.exception(
            "Failed to update processing_status (best-effort)",
            extra=log_extra,
        )
