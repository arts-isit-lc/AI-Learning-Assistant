"""Chatbot V2 Lambda handler — orchestrates the structured learning pipeline."""

import copy
import os
import json
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import boto3
import botocore.exceptions
import psycopg2
from aws_lambda_powertools import Logger

logger = Logger(service="chatbot-v2")

# X-Ray bootstrap
try:
    from aws_xray_sdk.core import patch_all, xray_recorder
    xray_recorder.configure(context_missing='LOG_ERROR')
    patch_all()
except Exception as e:
    print(f"X-Ray initialization failed (non-critical): {e}")

from state_machine import (create_default_state, serialize_state, deserialize_state,
    update_state, check_stage_advancement, check_module_completion,
    calculate_mastery_profile, calculate_coverage,
    required_concepts_discussed, completion_missing_requirements)
from evaluation import evaluate_answer
from concept_tracker import introduce_concepts, discuss_concepts, demonstrate_concepts, record_misunderstandings
from mode_selector import select_mode
from prompt_builder import build_system_prompt, build_tutor_system_prompt, build_completion_retry_prompt, build_completion_prompt
from retrieval_client import invoke_retrieval, get_bounded_history as get_retrieval_history
from streaming import stream_response, send_final, set_recipient as set_stream_recipient
from guardrails import load_guardrail_config, wrap_user_message, handle_guardrail_error, GUARDRAIL_SERVICE_ERROR_MESSAGE
from flags import GUARDRAIL_FAIL_CLOSED, CACHE_MODULE_METADATA, PARALLEL_EVAL_RETRIEVAL, ASYNC_RDS_PROJECTION, USE_CONVERSE_STREAMING
from history import load_chat_history, get_bounded_history, persist_message_pair, MAX_PROMPT_TURNS
from rds_projection import persist_message_to_rds, log_engagement
from constants.models import RESPONSE_MODEL_ID, RESPONSE_MAX_TOKENS
from math_classifier import classify_math_intent
from math_compute_client import invoke_math_compute
from rate_limit import consume_turn, seconds_until_reset, turns_per_hour
from tutor_integration import (
    is_tutor_active, should_enter_tutoring, create_tutor_state,
    process_tutor_turn, get_initial_tutor_prompt,
)

# Environment variables
REGION = os.environ.get("REGION", "ca-central-1")
RAG_RETRIEVAL_FUNCTION_ARN = os.environ.get("RAG_RETRIEVAL_FUNCTION_ARN", "")
SESSION_STATE_TABLE = os.environ.get("SESSION_STATE_TABLE", "")
CHAT_HISTORY_TABLE = os.environ.get("CHAT_HISTORY_TABLE", "")
# Per-user turn counter (security review M3). Unset = no limit (local tests).
CHAT_RATE_LIMIT_TABLE = os.environ.get("CHAT_RATE_LIMIT_TABLE", "")
DB_SECRET_ARN = os.environ.get("DB_SECRET_ARN", "")
DB_PROXY_ENDPOINT = os.environ.get("DB_PROXY_ENDPOINT", "")
APPSYNC_API_URL = os.environ.get("APPSYNC_API_URL", "")
APPSYNC_API_URL_PARAM = os.environ.get("APPSYNC_API_URL_PARAM", "")
GUARDRAIL_ID_PARAM = os.environ.get("GUARDRAIL_ID_PARAM", "")
GUARDRAIL_VERSION_PARAM = os.environ.get("GUARDRAIL_VERSION_PARAM", "")
MATH_COMPUTE_FUNCTION_ARN = os.environ.get("MATH_COMPUTE_FUNCTION_ARN", "")
RDS_PROJECTION_QUEUE_URL = os.environ.get("RDS_PROJECTION_QUEUE_URL", "")
# Runtime kill switch for cross-module file referencing. Defaults on; set to
# "false" to revert to module_id-only retrieval scoping without a redeploy.
ENABLE_CROSS_MODULE_REFERENCING = os.environ.get("ENABLE_CROSS_MODULE_REFERENCING", "true").lower() != "false"
# Neutral student turn used to drive the "complete" acknowledgement. On the
# completion turn the dedicated completion system prompt must be the ONLY thing
# steering generation; feeding the real teaching history + the student's latest
# (on-topic) answer biases the model back into asking another course question
# (observed in prod — the complete turn never congratulated). So the complete
# turn is generated from a clean context: empty history + this trigger.
COMPLETION_TRIGGER_MESSAGE = "I've just finished working through this module."
# Module-level singletons (initialized once per container)
_lambda_client = boto3.client("lambda", region_name=REGION)
_bedrock_client = boto3.client("bedrock-runtime", region_name=REGION)
_ssm_client = boto3.client("ssm", region_name=REGION)
_dynamodb_resource = boto3.resource("dynamodb", region_name=REGION)
_secrets_client = boto3.client("secretsmanager", region_name=REGION)
_sqs_client = boto3.client("sqs", region_name=REGION)

_guardrail_id: str | None = None
_guardrail_version: str | None = None
_appsync_url: str | None = None
_db_connection = None

CORS_HEADERS = {"Content-Type": "application/json", "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "*"}


# Input limits (security review L10), above the UI's own 2,096-character cap.
MAX_MESSAGE_CHARS = 4000
MAX_SESSION_NAME_CHARS = 200


# Security review L11: verify the RDS Proxy's certificate and host name, not just
# encrypt. The proxy presents an ACM certificate that chains to Amazon Trust
# Services roots, which this system bundle (Amazon Linux 2023 Lambda image)
# includes.
RDS_PROXY_CA_BUNDLE = "/etc/pki/tls/certs/ca-bundle.crt"


def _get_guardrail_config() -> tuple[str, str]:
    global _guardrail_id, _guardrail_version
    if _guardrail_id is None:
        _guardrail_id, _guardrail_version = load_guardrail_config(_ssm_client, GUARDRAIL_ID_PARAM, GUARDRAIL_VERSION_PARAM)
    return _guardrail_id, _guardrail_version


def _get_appsync_url() -> str:
    """Resolve the AppSync GraphQL URL, cached per container.

    Prefers the direct APPSYNC_API_URL env var; otherwise reads it once from the
    SSM parameter named by APPSYNC_API_URL_PARAM. The AppSync API is created in
    ApiGatewayStack (which depends on this function's stack), so the URL is passed
    indirectly via SSM to avoid a circular cross-stack dependency. Best-effort:
    on failure returns "" and streaming is silently skipped (see streaming.send_chunk).
    """
    global _appsync_url
    if _appsync_url is not None:
        return _appsync_url
    if APPSYNC_API_URL:
        _appsync_url = APPSYNC_API_URL
    elif APPSYNC_API_URL_PARAM:
        try:
            _appsync_url = _ssm_client.get_parameter(Name=APPSYNC_API_URL_PARAM)["Parameter"]["Value"]
        except Exception:
            logger.warning(
                "Failed to resolve AppSync URL from SSM; token streaming disabled",
                extra={"param": APPSYNC_API_URL_PARAM},
            )
            _appsync_url = ""
    else:
        _appsync_url = ""
    return _appsync_url


def _stream_final(session_id: str, *, llm_output: str | None = None, blocks=None,
                  session_name: str | None = None, llm_verdict: bool | None = None,
                  error: bool = False, session_state: dict | None = None) -> None:
    """Emit the SINGLE terminal stream message for a turn (best-effort).

    The AppSync stream is the authoritative delivery channel — the HTTP POST is a
    fire-and-forget trigger that can hit API Gateway's 29s timeout on a slow
    (multi-image) turn — so EVERY handler exit path emits exactly one of these:
    the final blocks + metadata on success, or error=True on failure. No-ops
    without a session_id (the client's watchdog is the backstop)."""
    if not session_id:
        return
    try:
        send_final(_get_appsync_url(), session_id, llm_output=llm_output, blocks=blocks,
                   session_name=session_name, llm_verdict=llm_verdict, error=error,
                   session_state=session_state)
    except Exception:
        logger.exception("Failed to emit terminal stream message (best-effort)")


def _get_db_connection():
    global _db_connection
    if _db_connection is None or _db_connection.closed:
        secret = json.loads(_secrets_client.get_secret_value(SecretId=DB_SECRET_ARN)["SecretString"])
        _db_connection = psycopg2.connect(
            f"dbname={secret['dbname']} user={secret['username']} password={secret['password']} "
            f"host={DB_PROXY_ENDPOINT} port={secret['port']} sslmode=verify-full sslrootcert={RDS_PROXY_CA_BUNDLE}"
        )
    return _db_connection


# One query proves the whole chain: the session belongs to the caller (via their
# enrolment's Student_Modules row), the module is that session's module, the
# module is active, and it belongs to the requested course. The course must also
# be Active, unless the caller is one of its instructors (preview): setting a
# course Inactive cuts its students off (security review M1). Same condition as
# cdk/lambda/lib/accessControl.js.
_SESSION_ACCESS_SQL = '''
    SELECT 1
    FROM "Sessions" s
    JOIN "Student_Modules" sm ON sm.student_module_id = s.student_module_id
    JOIN "Enrolments" e ON e.enrolment_id = sm.enrolment_id
    JOIN "Users" u ON u.user_id = e.user_id
    JOIN "Courses" c ON c.course_id = e.course_id
    JOIN "Course_Modules" cm ON cm.module_id = sm.course_module_id
    JOIN "Course_Concepts" cc ON cc.concept_id = cm.concept_id
    WHERE s.session_id = %s
      AND u.user_email = %s
      AND cm.module_id = %s
      AND e.course_id = %s
      AND cc.course_id = %s
      AND cm.status = 'active'
      AND (c.course_student_access = TRUE
           OR (e.enrolment_type = 'instructor' AND e.access_enabled IS NOT FALSE))
    LIMIT 1
'''


def _reset_db_connection() -> None:
    global _db_connection
    try:
        if _db_connection is not None:
            _db_connection.close()
    except Exception:
        pass
    _db_connection = None


def _caller_owns_session(email: str, course_id: str, module_id: str, session_id: str) -> bool:
    """True iff the caller may chat in this session.

    The student authorizer only proves "signed in". Without this check any
    signed-in user could chat against any course's material (a removed student
    kept full access), or name another student's session_id to pull that
    student's history into the model's context and write into it. Same rule as
    the student API's verifyStudentAccess + verifyStudentOwnsSession.

    All three ids are uuid columns; a malformed one is refused without querying.
    A warm connection the RDS proxy has dropped fails on first use, so a
    connection error is retried once on a fresh connection. Any other error
    propagates (the handler fails closed).
    """
    if not email:
        return False
    try:
        sid, mid, cid = (str(uuid.UUID(str(v))) for v in (session_id, module_id, course_id))
    except (ValueError, TypeError, AttributeError):
        return False

    for attempt in (1, 2):
        conn = _get_db_connection()
        try:
            cur = conn.cursor()
            try:
                cur.execute(_SESSION_ACCESS_SQL, (sid, email, mid, cid, cid))
                return cur.fetchone() is not None
            finally:
                cur.close()
        except (psycopg2.OperationalError, psycopg2.InterfaceError):
            _reset_db_connection()
            if attempt == 2:
                raise
        except Exception:
            try:
                conn.rollback()
            except Exception:
                pass
            raise
    return False


def _get_allowed_file_ids(module_id: str) -> list[str]:
    """Return the file_ids a module can retrieve: its own files + cross-module
    references (Module_File_References). Reuses the warm module-level connection.

    Best-effort: on any error returns [] so retrieval falls back to module_id
    scoping (safe default — never broadens scope on failure).
    """
    if not ENABLE_CROSS_MODULE_REFERENCING or not module_id:
        return []
    if not DB_SECRET_ARN or not DB_PROXY_ENDPOINT:
        return []
    try:
        conn = _get_db_connection()
        cur = conn.cursor()
        cur.execute(
            '''SELECT file_id FROM "Module_Files" WHERE module_id = %s
               UNION
               SELECT referenced_file_id FROM "Module_File_References" WHERE source_module_id = %s''',
            (module_id, module_id),
        )
        rows = cur.fetchall()
        cur.close()
        return [str(r[0]) for r in rows if r[0] is not None]
    except Exception:
        logger.exception("Failed to compute allowed_file_ids; falling back to module scope")
        try:
            _get_db_connection().rollback()
        except Exception:
            pass
        return []


def _load_module_concepts(course_id: str, module_id: str) -> tuple[list[str], str, str, str]:
    """Load module concepts/name/prompt and the course-wide system prompt.

    The module fields live on Course_Modules; the course system prompt lives on
    Courses (reached via Course_Concepts). A LEFT JOIN keeps this a single query
    AND preserves the module row even if the course link is missing (system
    prompt is then just ""), so module_name/topics behavior is unchanged.

    Returns:
        Tuple of (concepts list, module_name, module_prompt, course_system_prompt).
        module_prompt / course_system_prompt are "" when left blank (stored NULL).
    """
    conn = _get_db_connection()
    try:
        cur = conn.cursor()
        cur.execute(
            '''SELECT cm.generated_topics, cm.module_name, cm.module_prompt, c.system_prompt
               FROM "Course_Modules" cm
               LEFT JOIN "Course_Concepts" cc ON cc.concept_id = cm.concept_id
               LEFT JOIN "Courses" c ON c.course_id = cc.course_id
               WHERE cm.module_id = %s''',
            (module_id,),
        )
        row = cur.fetchone()
        cur.close()
        if row:
            topics_raw = row[0]
            module_name = row[1] or ""
            module_prompt = row[2] or ""
            course_system_prompt = row[3] or ""
            if topics_raw:
                topics = topics_raw if isinstance(topics_raw, list) else json.loads(topics_raw)
                # Handle double-encoded JSON (string containing a JSON string)
                if isinstance(topics, str):
                    topics = json.loads(topics)
                return (topics if isinstance(topics, list) else [], module_name, module_prompt, course_system_prompt)
            return ([], module_name, module_prompt, course_system_prompt)
        return ([], "", "", "")
    except Exception:
        logger.exception("Failed to load module_concepts from DB")
        conn.rollback()
        raise


def _load_other_module_names(course_id: str, current_module_id: str) -> list[str]:
    conn = _get_db_connection()
    try:
        cur = conn.cursor()
        cur.execute("""SELECT cm.module_name FROM "Course_Modules" cm
            JOIN "Course_Concepts" cc ON cc.concept_id = cm.concept_id
            WHERE cc.course_id = %s AND cm.module_id != %s""", (course_id, current_module_id))
        rows = cur.fetchall()
        cur.close()
        return [r[0] for r in rows if r[0]]
    except Exception:
        logger.exception("Failed to load other module names")
        conn.rollback()
        return []


def _load_session_state(session_id: str):
    """Load session state from DynamoDB. Raises ClientError on table access failure."""
    table = _dynamodb_resource.Table(SESSION_STATE_TABLE)
    item = table.get_item(Key={"session_id": session_id}).get("Item")
    return deserialize_state(item) if item else None


def _persist_session_state(state) -> None:
    table = _dynamodb_resource.Table(SESSION_STATE_TABLE)
    expected_version = state.state_version
    state.state_version = expected_version + 1
    item = serialize_state(state)
    try:
        table.put_item(
            Item=item,
            ConditionExpression="attribute_not_exists(state_version) OR state_version = :v",
            ExpressionAttributeValues={":v": expected_version},
        )
    except _dynamodb_resource.meta.client.exceptions.ConditionalCheckFailedException:
        logger.warning("State write conflict, retrying once", extra={"session_id": state.session_id})
        reloaded = _load_session_state(state.session_id)
        if reloaded is None:
            logger.exception("State write conflict and reload failed (best-effort)")
            return
        # Retry with a CONDITION against the reloaded version so a concurrent
        # writer is never blindly clobbered (M3). If it still conflicts, give up
        # rather than overwrite — losing this turn's state update is safer than
        # corrupting a newer one. (Full delta-merge intentionally deferred.)
        expected_version = reloaded.state_version
        state.state_version = expected_version + 1
        item = serialize_state(state)
        try:
            table.put_item(
                Item=item,
                ConditionExpression="attribute_not_exists(state_version) OR state_version = :v",
                ExpressionAttributeValues={":v": expected_version},
            )
        except Exception:
            logger.exception("State write retry also conflicted; skipping (best-effort)")


def _get_last_ai_question(chat_history: list[dict]) -> str:
    for msg in reversed(chat_history):
        if msg.get("role") == "assistant":
            return msg.get("content", "")
    return ""


def _eval_and_retrieve(run_evaluation, run_retrieval, parallel: bool):
    """Coordinate the evaluation and retrieval calls for a turn (#7).

    Args:
        run_evaluation: zero-arg callable returning the EvaluationResult or None.
        run_retrieval: callable taking a misunderstood-concepts list, returning
            the RetrievalResult or None.
        parallel: when True, run both concurrently (retrieval gets an empty
            misunderstood list = pre-evaluation learning state) and mark
            retrieval done; when False, run only the evaluation and leave
            retrieval to the caller (so it can use the post-evaluation context).

    Returns:
        (evaluation, retrieval_result_or_None, retrieval_done) tuple.
    """
    if parallel:
        with ThreadPoolExecutor(max_workers=2) as ex:
            eval_future = ex.submit(run_evaluation)
            retrieval_future = ex.submit(run_retrieval, [])
            return eval_future.result(), retrieval_future.result(), True
    return run_evaluation(), None, False


def _stream_with_guardrail_retry(
    system_prompt: str,
    user_message: str,
    prompt_history: list[dict],
    session_id: str,
    model_kwargs: dict,
    guardrail_id: str,
) -> str | dict:
    """Stream response with guardrail error retry logic.

    If a guardrail intervention occurs (content blocked), returns the redirect dict.
    If a guardrail service error occurs, retries once without guardrails.
    If retry also fails, raises to let the outer handler return 500.
    Returns the LLM output string on success.
    """
    try:
        return stream_response(
            _bedrock_client, model_id=RESPONSE_MODEL_ID, system_prompt=system_prompt,
            user_message=user_message, chat_history=prompt_history,
            appsync_url=_get_appsync_url(), session_id=session_id, model_kwargs=model_kwargs,
        )
    except Exception as e:
        # Check if this is a guardrail-related error
        guardrail_result = handle_guardrail_error(e, guardrail_id)
        if guardrail_result is not None:
            # Guardrail intervention (input or output blocked) — return redirect message
            return guardrail_result
        # Guardrail SERVICE error (not a content intervention).
        if GUARDRAIL_FAIL_CLOSED:
            # Fail closed (#11): do NOT regenerate without guardrails (that would
            # emit ungated content). Return a safe blocked-style message that the
            # handler already surfaces to the student.
            logger.warning("Guardrail service error; failing closed (no ungated retry)")
            return {
                "message": GUARDRAIL_SERVICE_ERROR_MESSAGE,
                "blocked": True,
                "type": "service_error",
            }
        # Default behavior: retry once without guardrails.
        logger.warning("Guardrail service error, retrying without guardrails")
        model_kwargs_no_guardrail = {k: v for k, v in model_kwargs.items() if k not in ("guardrail_id", "guardrail_version")}
        try:
            return stream_response(
                _bedrock_client, model_id=RESPONSE_MODEL_ID, system_prompt=system_prompt,
                user_message=user_message, chat_history=prompt_history,
                appsync_url=_get_appsync_url(), session_id=session_id, model_kwargs=model_kwargs_no_guardrail,
            )
        except Exception:
            logger.exception("Retry without guardrails also failed")
            raise


def _utc_now_iso() -> str:
    """Wall-clock UTC as a naive ISO-8601 string for the RDS ``time_sent``
    (``timestamp`` without tz) column.

    Captured in-app so message ordering reflects TURN time, not RDS-write time.
    Under ASYNC_RDS_PROJECTION the RDS projection is written LATER by the SQS
    consumer, so stamping the write time lets a synchronous guardrail-block turn
    (written immediately) sort ahead of a still-queued prior turn — the UI loads
    history ORDER BY time_sent, so that reordered the chat. UTC keeps it aligned
    with the DB's CURRENT_TIMESTAMP (RDS runs in UTC).
    """
    return datetime.now(timezone.utc).replace(tzinfo=None).isoformat(sep=" ")


def _persist_turn(session_id, message_content, llm_output, blocks, user_email, course_id, module_id,
                  user_time_sent=None, ai_time_sent=None) -> None:
    """Persist one completed turn consistently for every path (M5).

    DynamoDB (canonical text log) is written FIRST so a delayed/failed RDS
    projection never loses a message; the RDS projection (blocks-aware, for UI
    history) is written async via SQS when ASYNC_RDS_PROJECTION is on, else
    synchronously with engagement logging. Best-effort throughout.

    ``user_time_sent`` / ``ai_time_sent`` are the turn's timestamps (ISO
    strings). They are threaded through BOTH projection modes so RDS ``time_sent``
    reflects TURN time rather than write time (see _utc_now_iso). None falls back
    to the server clock inside persist_message_to_rds.
    """
    # DynamoDB = canonical source of truth (text log)
    try:
        persist_message_pair(CHAT_HISTORY_TABLE, session_id, message_content or "[Initial greeting]", llm_output, _dynamodb_resource)
    except Exception:
        logger.exception("Chat history persistence failed (best-effort)")

    # RDS = projection for UI session history (carries render blocks)
    if ASYNC_RDS_PROJECTION and RDS_PROJECTION_QUEUE_URL:
        try:
            _sqs_client.send_message(
                QueueUrl=RDS_PROJECTION_QUEUE_URL,
                MessageBody=json.dumps({
                    "session_id": session_id,
                    "message_content": message_content,
                    "llm_output": llm_output,
                    "blocks": blocks,
                    "user_email": user_email,
                    "course_id": course_id,
                    "module_id": module_id,
                    # Turn timestamps ride along so the (delayed) consumer stamps
                    # time_sent with TURN time, not its processing time.
                    "user_time_sent": user_time_sent,
                    "ai_time_sent": ai_time_sent,
                }),
            )
        except Exception:
            logger.exception("RDS projection enqueue failed (best-effort)")
    else:
        try:
            conn = _get_db_connection()
            if message_content:
                persist_message_to_rds(conn, session_id, message_content, student_sent=True, time_sent=user_time_sent)
                log_engagement(conn, user_email, course_id, module_id, "message creation")
            persist_message_to_rds(conn, session_id, llm_output, student_sent=False, blocks=blocks, time_sent=ai_time_sent)
            log_engagement(conn, user_email, course_id, module_id, "AI message creation")
        except Exception:
            logger.exception("RDS projection failed (best-effort)")


def _session_state_view(state) -> dict:
    """Canonical session_state view returned to the client on EVERY exit (M6).

    One shared shape guarantees the normal, guardrail-block, tutor, and
    tutor-block responses all expose the same keys, so the frontend can rely on
    a stable schema regardless of which path produced the turn.
    """
    return {
        "stage": state.stage,
        "module_complete": state.module_complete,
        "engagement_score": state.engagement_score,
        "concepts_demonstrated": state.concepts_demonstrated,
        "tutor_active": is_tutor_active(state),
        "interactions": state.interactions,
        "concepts_discussed_count": len(state.concepts_discussed),
        "module_concepts_count": len(state.module_concepts),
        "required_concepts": required_concepts_discussed(len(state.module_concepts)),
        "missing_requirements": completion_missing_requirements(state),
    }


def _caller_email(event) -> str:
    """The email the API Gateway authorizer proved, lower-cased, or "" if absent.

    Emails compare in lower case everywhere (security review L9).
    """
    request_context = (event or {}).get("requestContext") or {}
    authorizer = request_context.get("authorizer") or {}
    return (authorizer.get("email") or "").strip().lower()


def _caller_id(event) -> str:
    """The caller's Cognito sub from the API Gateway authorizer, or "" if absent."""
    request_context = (event or {}).get("requestContext") or {}
    authorizer = request_context.get("authorizer") or {}
    return authorizer.get("userId") or ""


@logger.inject_lambda_context(clear_state=True)
def handler(event, context):
    """Chatbot V2 Lambda handler — full learning pipeline orchestration."""
    # Daily EventBridge keep-warm ping (cdk/lib/warmup.ts): return before any
    # I/O so the function is never idle long enough to go Inactive.
    if event.get("warmup"):
        logger.info("Warm-up ping")
        return {"warmup": True}

    # Every chunk this invocation streams is addressed to the caller; AppSync
    # delivers it only to a subscriber with the same Cognito sub. Set on every
    # invocation so a warm environment never reuses the previous caller's id.
    # Setting it before the access check is safe: whatever is streamed can only
    # reach the caller themselves.
    set_stream_recipient(_caller_id(event))

    # Bound before the try so the outer except handlers can stream a terminal
    # error (the stream is authoritative; the client renders/aborts from it).
    session_id = ""
    try:
        # Parse request
        query_params = event.get("queryStringParameters", {}) or {}
        course_id = query_params.get("course_id", "")
        session_id = query_params.get("session_id", "")
        module_id = query_params.get("module_id", "")
        session_name = query_params.get("session_name", "New Chat")
        body = json.loads(event.get("body", "{}") or "{}")
        message_content = body.get("message_content") or ""

        # The caller is the email the authorizer proved, never a query parameter.
        user_email = _caller_email(event)

        # Validate required params
        if not course_id:
            return {"statusCode": 400, "headers": CORS_HEADERS, "body": json.dumps("Missing required parameter: course_id")}
        if not session_id:
            return {"statusCode": 400, "headers": CORS_HEADERS, "body": json.dumps("Missing required parameter: session_id")}
        if not module_id:
            return {"statusCode": 400, "headers": CORS_HEADERS, "body": json.dumps("Missing required parameter: module_id")}
        # Security review L10: the UI caps messages at 2,096 characters; anything
        # longer (or not text) comes from outside the app.
        if not isinstance(message_content, str) or len(message_content) > MAX_MESSAGE_CHARS:
            return {"statusCode": 400, "headers": CORS_HEADERS, "body": json.dumps("message_content is too long")}
        if not isinstance(session_name, str) or len(session_name) > MAX_SESSION_NAME_CHARS:
            return {"statusCode": 400, "headers": CORS_HEADERS, "body": json.dumps("session_name is too long")}

        logger.append_keys(session_id=session_id, course_id=course_id)
        logger.info("Processing chatbot V2 request")

        # Latency instrumentation (diagnostic): time each major phase and emit a
        # single structured "latency_breakdown" log before returning, so
        # CloudWatch shows where a turn's wall time goes (retrieval round-trip vs
        # pre-generation prep vs the streamed generation). Paired with
        # streaming.py's per-stream ttft_ms (time to first token).
        _t0 = time.perf_counter()
        _timings: dict = {}

        # Step 0: Authorization. The caller must be enrolled in the course and
        # own this session of this (active) module. Refusals stream nothing: the
        # stream belongs to the session, and the caller is not its owner. A DB
        # failure fails closed (503) and ends the owner's stream with an error,
        # like the other DB-failure paths.
        if not user_email:
            return {"statusCode": 401, "headers": CORS_HEADERS, "body": json.dumps("Unauthorized")}
        try:
            _t = time.perf_counter()
            has_access = _caller_owns_session(user_email, course_id, module_id, session_id)
            _timings["access_check_ms"] = round((time.perf_counter() - _t) * 1000, 2)
        except (psycopg2.Error, botocore.exceptions.ClientError):
            logger.exception("Access check failed (database unavailable)")
            _stream_final(session_id, error=True)
            return {"statusCode": 503, "headers": CORS_HEADERS, "body": json.dumps("Service temporarily unavailable")}
        if not has_access:
            logger.warning("Chat access denied: caller is not enrolled or does not own the session",
                           extra={"module_id": module_id})
            return {"statusCode": 403, "headers": CORS_HEADERS, "body": json.dumps("Forbidden")}

        # Per-user turn limit (security review M3). After the access check, so
        # refused requests don't count; before any model call, so a refused turn
        # costs nothing. Nothing is streamed: the client reads the 429.
        if CHAT_RATE_LIMIT_TABLE:
            caller_id = _caller_id(event)
            limit = turns_per_hour()
            if caller_id and not consume_turn(_dynamodb_resource.Table(CHAT_RATE_LIMIT_TABLE), caller_id, limit):
                retry_after = seconds_until_reset()
                # The ObservabilityStack alarm counts this exact message.
                logger.warning("Chat rate limit exceeded",
                               extra={"user_id": caller_id, "limit": limit, "retry_after_seconds": retry_after})
                return {
                    "statusCode": 429,
                    "headers": {**CORS_HEADERS, "Retry-After": str(retry_after)},
                    "body": json.dumps({"error": "rate_limited", "retry_after_seconds": retry_after}),
                }

        # Wall-clock turn start = the user message's time_sent. Threaded into
        # every persist path so RDS history ordering reflects TURN time, not
        # (async) write time (see _utc_now_iso). The AI message's time_sent is
        # captured at persist time below, after generation.
        turn_started_at = _utc_now_iso()

        guardrail_id, guardrail_version = _get_guardrail_config()

        # Step 1: Load session state — DynamoDB failure → 503
        try:
            _t = time.perf_counter()
            state = _load_session_state(session_id)
            _timings["state_load_ms"] = round((time.perf_counter() - _t) * 1000, 2)
        except (botocore.exceptions.ClientError, botocore.exceptions.EndpointConnectionError):
            logger.exception("Session_State_Table read failure")
            _stream_final(session_id, error=True)
            return {"statusCode": 503, "headers": CORS_HEADERS, "body": json.dumps("Service temporarily unavailable")}

        is_new_session = state is None
        if is_new_session:
            state = create_default_state(session_id)

        # Step 2: Load module_concepts on new session — DB failure → 503
        if is_new_session:
            try:
                state.module_concepts, module_name, module_prompt, course_system_prompt = _load_module_concepts(course_id, module_id)
                if CACHE_MODULE_METADATA:
                    state.module_name = module_name
                    state.module_prompt = module_prompt
                    state.course_system_prompt = course_system_prompt
                logger.info("Loaded module_concepts", extra={"count": len(state.module_concepts), "module_name": module_name, "has_module_prompt": bool(module_prompt), "has_course_prompt": bool(course_system_prompt)})
            except (psycopg2.OperationalError, psycopg2.InterfaceError, botocore.exceptions.ClientError):
                logger.exception("DB connection failure during module context retrieval")
                _stream_final(session_id, error=True)
                return {"statusCode": 503, "headers": CORS_HEADERS, "body": json.dumps("Service temporarily unavailable")}
        else:
            # For existing sessions, load module name + instructor prompts for prompt context.
            if CACHE_MODULE_METADATA and state.module_name:
                module_name = state.module_name  # cached (#10) — skip the Postgres round-trip
                module_prompt = state.module_prompt  # cached alongside module_name
                course_system_prompt = state.course_system_prompt  # cached alongside module_name
            else:
                try:
                    _, module_name, module_prompt, course_system_prompt = _load_module_concepts(course_id, module_id)
                except Exception:
                    module_name = session_name
                    module_prompt = ""
                    course_system_prompt = ""
                if CACHE_MODULE_METADATA:
                    state.module_name = module_name
                    state.module_prompt = module_prompt
                    state.course_system_prompt = course_system_prompt

        # Use module_name as the topic (session_name is often just "New chat")
        topic = module_name or session_name

        # Load chat history
        _t = time.perf_counter()
        chat_history = load_chat_history(CHAT_HISTORY_TABLE, session_id, _dynamodb_resource)
        _timings["history_load_ms"] = round((time.perf_counter() - _t) * 1000, 2)

        # ─── V2 Math Tutoring: if tutor is active, route through tutor runtime ───
        if message_content and is_tutor_active(state):
            logger.info("Math tutor active — routing through tutor runtime")
            state.tutor_state, tutor_prompt = process_tutor_turn(state.tutor_state, message_content)

            if tutor_prompt:
                # Use tutor prompt as system prompt for LLM rendering.
                # The guardContent XML tags are InvokeModel input-tagging syntax;
                # on the ConverseStream path guardrailConfig assesses the whole
                # turn, so we skip the tags (they'd otherwise reach Claude as
                # literal text).
                guardrail_tags = "" if USE_CONVERSE_STREAMING else (wrap_user_message(message_content) if message_content else "")
                system_prompt = build_tutor_system_prompt(tutor_prompt, guardrail_tags)

                prompt_history = get_bounded_history(chat_history, MAX_PROMPT_TURNS)
                model_kwargs = {"max_tokens": RESPONSE_MAX_TOKENS, "guardrail_id": guardrail_id, "guardrail_version": guardrail_version}

                llm_output = _stream_with_guardrail_retry(
                    system_prompt=system_prompt,
                    user_message=message_content,
                    prompt_history=prompt_history,
                    session_id=session_id,
                    model_kwargs=model_kwargs,
                    guardrail_id=guardrail_id,
                )

                # Handle guardrail block
                if isinstance(llm_output, dict) and llm_output.get("blocked"):
                    try:
                        conn = _get_db_connection()
                        persist_message_to_rds(conn, session_id, message_content, student_sent=True, time_sent=turn_started_at)
                        persist_message_to_rds(conn, session_id, llm_output["message"], student_sent=False, time_sent=_utc_now_iso())
                    except Exception:
                        logger.exception("RDS projection failed on guardrail block (best-effort)")
                    blocked_blocks = [{"type": "text", "content": llm_output["message"]}]
                    # Authoritative delivery over the stream (mirrors the normal
                    # path): a guardrail redirect is a shown message, not a
                    # failure — no error flag. Without this terminal message the
                    # tutor turn streamed nothing final and the client hung until
                    # its watchdog fired.
                    _stream_final(session_id, llm_output=llm_output["message"], blocks=blocked_blocks,
                                  session_name=session_name, llm_verdict=state.module_complete,
                                  session_state=_session_state_view(state))
                    return {"statusCode": 200, "headers": CORS_HEADERS, "body": json.dumps({
                        "session_name": session_name,
                        "llm_output": llm_output["message"],
                        "blocks": blocked_blocks,
                        "llm_verdict": state.module_complete,
                        "session_state": _session_state_view(state),
                    })}

                # Persist one completed tutor turn via the shared helper
                # (canonical-first, engagement-logged, block-aware). Tutor
                # replies are text-only, so blocks is a single text block —
                # this makes tutor turns reconstruct correctly on history reload.
                tutor_blocks = [{"type": "text", "content": llm_output}]
                _persist_turn(session_id, message_content, llm_output, tutor_blocks, user_email, course_id, module_id,
                              user_time_sent=turn_started_at, ai_time_sent=_utc_now_iso())
                state.interactions += 1
                _persist_session_state(state)

                # Authoritative delivery: emit the single terminal stream message
                # so a slow tutor turn (past API Gateway's 29s cap) still renders
                # on the client instead of hanging until its watchdog fires.
                _stream_final(session_id, llm_output=llm_output, blocks=tutor_blocks,
                              session_name=session_name, llm_verdict=state.module_complete,
                              session_state=_session_state_view(state))

                return {
                    "statusCode": 200,
                    "headers": CORS_HEADERS,
                    "body": json.dumps({
                        "session_name": session_name,
                        "llm_output": llm_output,
                        "blocks": tutor_blocks,
                        "llm_verdict": state.module_complete,
                        "session_state": _session_state_view(state),
                    }),
                }

        # Steps 3-10 (evaluation + eval-driven state updates + retrieval).
        #
        # Retrieval inputs that do NOT depend on this turn's evaluation are
        # computed up front, so retrieval can optionally run concurrently with
        # the evaluation LLM call (#7, PARALLEL_EVAL_RETRIEVAL).
        if message_content:
            retrieval_query = message_content
        elif state.module_concepts:
            retrieval_query = f"Overview of: {', '.join(state.module_concepts[:3])}"
        else:
            retrieval_query = f"Introduce the topic: {topic}"

        # Allowed file ids are static per module; cache in session state (#10)
        # when enabled to avoid the Module_Files UNION query every turn. Note the
        # staleness tradeoff (files added mid-session aren't seen until the
        # session resets) — acceptable for short learning sessions, hence flagged.
        if CACHE_MODULE_METADATA and state.allowed_file_ids:
            allowed_file_ids = state.allowed_file_ids
        else:
            allowed_file_ids = _get_allowed_file_ids(module_id)
            if CACHE_MODULE_METADATA and allowed_file_ids:
                state.allowed_file_ids = allowed_file_ids

        eval_should_run = bool(state.interactions > 0 and message_content)

        def _run_evaluation():
            if not eval_should_run:
                return None
            _et = time.perf_counter()
            last_ai_question = _get_last_ai_question(chat_history)
            concepts_str = ", ".join(state.concepts_exposed[-10:]) if state.concepts_exposed else ""
            result = evaluate_answer(
                _bedrock_client, topic=topic, stage=state.stage,
                last_ai_question=last_ai_question, student_answer=message_content,
                concepts=concepts_str, module_concepts=state.module_concepts,
            )
            _timings["eval_ms"] = round((time.perf_counter() - _et) * 1000, 2)
            return result

        def _run_retrieval(concepts_misunderstood):
            learning_context = {
                "stage": state.stage,
                "concepts_demonstrated": state.concepts_demonstrated,
                "concepts_misunderstood": concepts_misunderstood,
            }
            _rt = time.perf_counter()
            result = invoke_retrieval(
                _lambda_client, function_arn=RAG_RETRIEVAL_FUNCTION_ARN,
                query=retrieval_query,
                session_id=session_id, course_id=course_id,
                allowed_file_ids=allowed_file_ids,
                chat_history=get_retrieval_history(chat_history, 4),
                learning_context=learning_context,
                module_id=module_id,
            )
            _timings["retrieval_ms"] = round((time.perf_counter() - _rt) * 1000, 2)
            return result

        # Run evaluation and retrieval — concurrently when PARALLEL_EVAL_RETRIEVAL
        # is on AND an evaluation will happen this turn (#7). In parallel mode
        # retrieval uses the pre-evaluation learning state (minor staleness in the
        # retrieval hint only); the sequential path runs retrieval below with the
        # post-evaluation context. Helpers only READ state + call thread-safe boto3
        # clients, so there is no shared-mutable-state race.
        evaluation, retrieval_result, retrieval_done = _eval_and_retrieve(
            _run_evaluation,
            _run_retrieval,
            parallel=PARALLEL_EVAL_RETRIEVAL and eval_should_run,
        )

        if evaluation is not None:
            logger.info("Evaluation complete", extra={"correct": evaluation.correct, "partial": evaluation.partial})

        # Security review M2: keep the state as it was before this answer was
        # graded. If the guardrail then blocks the student's input (a prompt
        # attack, for example), the turn is undone and its grading never counts.
        state_before_turn = copy.deepcopy(state)

        # Step 4: Update state
        if evaluation is not None:
            state = update_state(state, evaluation)

        # Step 5: Update concept progress
        if evaluation is not None:
            if evaluation.concepts_demonstrated:
                state = demonstrate_concepts(state, evaluation.concepts_demonstrated)
                state = discuss_concepts(state, evaluation.concepts_demonstrated)
            if evaluation.concepts_misunderstood:
                state = record_misunderstandings(state, evaluation.concepts_misunderstood)

        # Step 6: Check module completion
        if not state.module_complete:
            state.module_complete = check_module_completion(state)

        # Diagnostic probe (spec: module-completion-evidence, Phase 1). NON-behavioral.
        # Surfaces every completion-gate input plus the evaluator's RAW vs
        # canonical-filtered demonstrated concepts, so we can measure how much the
        # exact-string filter discards. `missing_requirements` names which gate
        # inputs aren't satisfied yet ([] == complete; mirrors the real gate).
        logger.info("module_completion_probe", extra={
            "module_concepts_count": len(state.module_concepts),
            "concepts_exposed": state.concepts_exposed,
            "concepts_discussed": state.concepts_discussed,
            "concepts_demonstrated": state.concepts_demonstrated,
            "eval_raw_demonstrated": evaluation.raw_concepts_demonstrated if evaluation is not None else [],
            "eval_kept_demonstrated": evaluation.concepts_demonstrated if evaluation is not None else [],
            "interactions": state.interactions,
            "engagement_score": state.engagement_score,
            "required_concepts": required_concepts_discussed(len(state.module_concepts)),
            "module_complete": state.module_complete,
            "missing_requirements": completion_missing_requirements(state),
        })

        # Step 7: Check stage advancement
        previous_stage = state.stage
        check_stage_advancement(state)
        advanced = state.stage != previous_stage

        # Step 8: Select mode
        mode = select_mode(state, evaluation, advanced)

        # Deferred-completion latch (trigger turn). If the metrics gate first
        # tripped THIS turn, select_mode has already chosen the student's normal
        # instructional mode above (module_complete does NOT force "complete") —
        # so their in-flight answer still gets a real reply. Latch pending now so
        # the NEXT turn delivers the congratulation from a clean context.
        #
        # Ordering is deliberate: setting completion_pending before select_mode
        # would collapse the deferral (the trigger turn would resolve straight to
        # "complete"). The `not completion_pending` guard makes this a no-op on
        # the deferred turn itself (mode is already "complete" there).
        #
        # Tradeoff: if the student never sends another message they won't see the
        # chat congratulation. module_complete is already latched (the card shows
        # COMPLETED), and that is preferred over swallowing their final answer
        # with a bare "Congratulations!".
        if state.module_complete and not state.completion_message_sent and not state.completion_pending:
            state.completion_pending = True
            logger.info("Completion deferred one turn", extra={"selected_mode": mode, "stage": state.stage})

        logger.info("Mode selected", extra={"mode": mode, "stage": state.stage,
                                             "completion_pending": state.completion_pending})
        # Persist the selected mode so the course-progress debug view can surface
        # the (otherwise transient) Socratic hint escalation. Only set here on the
        # Socratic path — tutor turns return earlier and keep the prior value.
        state.last_mode = mode

        # Advance hint escalation when a hint mode is chosen (M7). Without this,
        # hint_level never rises, so `hint_scaffold` is unreachable and escalation
        # is dead. check_stage_advancement resets hint_level on stage advancement.
        if mode in ("hint_nudge", "hint_scaffold"):
            state.hint_level += 1
            state.hint_count += 1

        # Step 9: Handle completion mode. completion_message_sent is NOT latched
        # here — it is set once the OUTCOME is known (below), so an input-blocked
        # completion turn (where the student never saw a congratulation) does not
        # burn the one-shot completion and re-attempts it on the next clean turn.
        other_modules: list[str] = []
        if mode == "complete":
            other_modules = _load_other_module_names(course_id, module_id)

        # Step 10: Retrieval. The sequential path runs it now with the
        # post-evaluation learning context (unchanged behavior); the parallel
        # path already ran it above. SKIP entirely on the completion turn — the
        # completion message is a congratulation, not a grounded answer, and
        # injecting RAG context is what made the model keep TEACHING instead of
        # acknowledging completion. (In parallel mode retrieval may have already
        # run at Step 3; its result is simply ignored below for mode=="complete".)
        if not retrieval_done and mode != "complete":
            retrieval_result = _run_retrieval(
                evaluation.concepts_misunderstood if evaluation else []
            )
        rag_context = "" if mode == "complete" else (retrieval_result.answer if retrieval_result else "")
        logger.info("RAG context received", extra={"rag_context_length": len(rag_context), "rag_context_preview": rag_context[:500]})

        # Introduce concepts from RAG context (never on the completion turn — its
        # rag_context is intentionally empty).
        if mode != "complete" and retrieval_result and state.module_concepts:
            mentioned = [c for c in state.module_concepts if c.lower() in rag_context.lower()]
            if mentioned:
                state = introduce_concepts(state, mentioned)

        # Select figures/tables/formulas up front so their descriptions can
        # ground the response text (H6/M1). Without this the response LLM only
        # sees the retrieval answer and disclaims ("couldn't find that in the
        # retrieved materials") a block the display path simultaneously shows.
        #
        # EXCEPTION — the auto-generated greeting (the "greet" turn with no
        # student message) has no query, so retrieval runs on a synthesized
        # topic-overview query. Attaching whatever figures/tables/formulas
        # surface for that query dumps PDF pages under the greeting (e.g. whenever
        # the retriever escalated on image hits, select_figures attaches the top
        # images even with no figure reference in the query). Keep that opening
        # message purely conversational: skip the visual blocks AND their
        # grounding, but keep rag_context so the opening question stays grounded
        # in text. A first turn that DOES carry a student message (so it could
        # reference a figure) is left on the normal path and still shows visuals.
        if (mode == "greet" and not message_content) or mode == "complete":
            # No visual blocks on the auto-greeting or the completion message —
            # both are purely conversational (the completion turn skips retrieval
            # entirely, so there are no figures/tables/formulas to attach anyway).
            selected_figures, table_blocks, formula_blocks, grounding = [], [], [], ""
        else:
            try:
                from figure_selection import (
                    select_figures as select_figs, select_tables, select_formulas,
                    build_figure_grounding, build_table_grounding, build_formula_grounding,
                    build_comparison_grounding, build_formula_comparison_grounding,
                    build_cross_modal_reinforcement,
                )
                selected_figures = select_figs(retrieval_result, retrieval_query)
                table_blocks = select_tables(retrieval_result, retrieval_query)
                formula_blocks = select_formulas(retrieval_result, retrieval_query)
                grounding = "\n\n".join(g for g in (
                    build_figure_grounding(retrieval_result, selected_figures),
                    build_table_grounding(table_blocks),
                    build_comparison_grounding(table_blocks, retrieval_query),
                    build_cross_modal_reinforcement(table_blocks, selected_figures, retrieval_query),
                    build_formula_grounding(formula_blocks),
                    build_formula_comparison_grounding(formula_blocks, retrieval_query),
                ) if g)
            except Exception:
                logger.exception("Block selection/grounding failed (pre-generation)")
                selected_figures, table_blocks, formula_blocks, grounding = [], [], [], ""
        if grounding:
            rag_context = f"{rag_context}\n\n{grounding}" if rag_context else grounding

        # Step 10.5: Math compute (if query contains explicit math)
        math_compute_context = ""
        if message_content:
            math_class = classify_math_intent(message_content)
            if math_class.needs_compute_lambda():
                compute_result = invoke_math_compute(
                    _lambda_client,
                    function_arn=MATH_COMPUTE_FUNCTION_ARN,
                    classification=math_class,
                )
                if compute_result is not None:
                    # Check if we should enter tutoring mode (V2)
                    if should_enter_tutoring(math_class, compute_result):
                        # steps were already attached to answer["_steps"] by the
                        # math_compute_client; just record the operation for the tutor.
                        compute_result.answer["_operation"] = math_class.operation_hint

                        state.tutor_state = create_tutor_state(compute_result)
                        math_compute_context = get_initial_tutor_prompt(state.tutor_state)
                        logger.info(
                            "Entering math tutoring mode",
                            extra={
                                "operation": math_class.operation_hint,
                                "step_count": len(state.tutor_state.get("step_list", [])),
                            },
                        )
                    else:
                        # V1 behavior: inject verified result directly
                        math_compute_context = compute_result.get_prompt_injection()
                    logger.info(
                        "Math compute processed",
                        extra={
                            "status": compute_result.status,
                            "has_answer": compute_result.success,
                            "tutoring_mode": is_tutor_active(state),
                            "injection_length": len(math_compute_context),
                        },
                    )
            elif math_class.is_discourse_reference and math_class.compute:
                # V1: explicit rejection of discourse references for compute
                math_compute_context = (
                    "MATH COMPUTE: The student is referencing a previous mathematical object "
                    "(e.g., 'the matrix above', 'that one'). You cannot resolve this.\n"
                    "Ask the student to provide the matrix or equation directly so you can "
                    "compute it accurately. Be helpful and suggest a format like [[2,1],[1,2]]."
                )

        # Step 11: Build system prompt
        context_vars = {
            "difficulty": state.stage,
            "concept": state.concepts_exposed[-1] if state.concepts_exposed else topic,
            "missing_concept": (evaluation.concepts_misunderstood[0] if evaluation and evaluation.concepts_misunderstood else topic),
            "mastered_concept": (evaluation.concepts_demonstrated[0] if evaluation and evaluation.concepts_demonstrated else ""),
            "next_concept": (state.module_concepts[len(state.concepts_discussed) % len(state.module_concepts)] if state.module_concepts else topic),
            "concepts_discussed": ", ".join(state.concepts_discussed),
            "other_modules": ", ".join(other_modules) if other_modules else "explore related topics",
        }
        # On the ConverseStream path guardrailConfig assesses the full turn, so
        # skip the InvokeModel input-tagging XML wrapper (see tutor path above).
        guardrail_tags = "" if USE_CONVERSE_STREAMING else (wrap_user_message(message_content) if message_content else "")
        if mode == "complete":
            # Dedicated completion prompt (no Socratic identity, no RAG context)
            # so the acknowledgement is the model's ONLY task and doesn't get
            # out-competed into another teaching question. Suggests the module's
            # not-yet-covered topics first, else other modules.
            remaining_topics = [c for c in state.module_concepts if c not in state.concepts_discussed]
            system_prompt = build_completion_prompt(
                topic, state.concepts_discussed, remaining_topics, other_modules
            )
            if guardrail_tags:
                system_prompt = f"{system_prompt}\n\n{guardrail_tags}"
        else:
            # Instructor's course-wide + per-module prompts steer the normal
            # teaching turns. Deliberately NOT passed to build_completion_prompt
            # (above) — the completion turn is kept minimal so nothing competes
            # with the "acknowledge completion" instruction.
            system_prompt = build_system_prompt(mode, topic, context_vars, rag_context, guardrail_tags, module_prompt, course_system_prompt)
            # Inject math compute results into system prompt (before guardrail tags, after RAG context)
            if math_compute_context:
                system_prompt = f"{system_prompt}\n\n{math_compute_context}"

        # Step 12: Stream response — with guardrail service error retry
        prompt_history = get_bounded_history(chat_history, MAX_PROMPT_TURNS)
        model_kwargs = {"max_tokens": RESPONSE_MAX_TOKENS, "guardrail_id": guardrail_id, "guardrail_version": guardrail_version}
        user_msg = message_content or f"Start the conversation about {topic}"

        # Completion turn: generate from a CLEAN context so the dedicated
        # completion prompt is the sole driver. The teaching history + the
        # student's latest on-topic message otherwise pull the model back into
        # asking another course question instead of acknowledging completion.
        # This also flows into the output-guardrail retry below (same vars).
        if mode == "complete":
            prompt_history = []
            user_msg = COMPLETION_TRIGGER_MESSAGE

        _timings["time_to_generation_ms"] = round((time.perf_counter() - _t0) * 1000, 2)
        _gen_t = time.perf_counter()
        llm_output = _stream_with_guardrail_retry(
            system_prompt=system_prompt,
            user_message=user_msg,
            prompt_history=prompt_history,
            session_id=session_id,
            model_kwargs=model_kwargs,
            guardrail_id=guardrail_id,
        )
        _timings["generation_ms"] = round((time.perf_counter() - _gen_t) * 1000, 2)

        # Option C: a blocked COMPLETION message must not degrade to the generic
        # guardrail redirect ("Let me rephrase..."), which destroys the moment the
        # student earned. Retry ONCE with a constrained prompt that drops the
        # "suggest other modules" content (the likely off-topic trigger) and just
        # acknowledges completion. Scoped narrowly: only a "complete" turn blocked
        # on OUTPUT — input blocks (retrying the output can't fix the input) and
        # every non-completion turn are untouched. If the retry also blocks,
        # llm_output stays the original blocked result and falls through to the
        # blocked path, which still persists completion state (so the loop can't
        # recur regardless of the retry outcome).
        completion_retry_succeeded = False
        if (mode == "complete"
                and isinstance(llm_output, dict) and llm_output.get("blocked")
                and llm_output.get("type") == "output"):
            logger.info("Completion message blocked on output; retrying with constrained prompt")
            retry_output = _stream_with_guardrail_retry(
                system_prompt=build_completion_retry_prompt(),
                user_message=user_msg,
                prompt_history=prompt_history,
                session_id=session_id,
                model_kwargs=model_kwargs,
                guardrail_id=guardrail_id,
            )
            if isinstance(retry_output, dict) and retry_output.get("blocked"):
                logger.warning("Constrained completion retry also blocked by guardrail")
            else:
                llm_output = retry_output
                completion_retry_succeeded = True

        # If guardrail retry produced a blocked redirect, return it directly
        if isinstance(llm_output, dict) and llm_output.get("blocked"):
            block_stage = llm_output.get("type")  # "input" | "output" | "service_error"
            # Completion latch decision (Option C UX):
            # - OUTPUT block reaching here means the constrained retry ALSO failed
            #   → latch so we don't retry every turn forever; the student saw the
            #   fallback redirect, so the source is "blocked_fallback".
            # - INPUT block means the STUDENT's message was blocked and no
            #   completion message was ever produced → do NOT latch, so the next
            #   clean turn re-attempts the congratulation. module_complete (a
            #   metrics verdict) stays true regardless.
            if mode == "complete" and block_stage == "output":
                state.completion_message_sent = True
                state.completion_message_source = "blocked_fallback"
                # sent latched → clear the deferral (invariant: sent and pending
                # are mutually exclusive). An INPUT block leaves both flags as-is
                # so the congratulation re-attempts next clean turn.
                state.completion_pending = False
            # Diagnostic: capture stage + action + assessment EXPLICITLY (don't
            # leave it to be inferred later) so a real intervention is diagnosable.
            logger.warning("Guardrail blocked turn", extra={
                "completion_attempt": mode == "complete",
                "guardrail_trigger_stage": block_stage,
                "guardrail_action": "GUARDRAIL_INTERVENED",
                "guardrail_assessment": llm_output.get("assessment"),
                "mode": mode,
                "module_complete": state.module_complete,
                "completion_message_sent": state.completion_message_sent,
                "completion_message_source": state.completion_message_source,
            })
            # M16: a blocked turn is persisted to the RDS projection (so the UI
            # history still shows the exchange) but intentionally NOT to the
            # DynamoDB canonical log — blocked content must never be replayed to
            # the model as chat history on a later turn.
            try:
                conn = _get_db_connection()
                if message_content:
                    persist_message_to_rds(conn, session_id, message_content, student_sent=True, time_sent=turn_started_at)
                persist_message_to_rds(conn, session_id, llm_output["message"], student_sent=False, time_sent=_utc_now_iso())
            except Exception:
                logger.exception("RDS projection failed on guardrail block (best-effort)")
            # Business state MUST latch even when the presentation layer (the
            # generated message) is blocked by the content filter. The completion
            # VERDICT is decided by engagement metrics in Step 6, not by the
            # message clearing the guardrail, so advancing state here is safe and
            # correct. Without this, a blocked "complete" turn persisted nothing,
            # leaving the impossible state module_complete=true /
            # completion_message_sent=false — so the NEXT turn re-selected
            # "complete", regenerated, and was blocked again: an infinite
            # completion loop that never latches post_completion. Mirror the
            # normal turn's end-of-turn bookkeeping (interactions + state persist).
            if block_stage == "input":
                # The student's own message was blocked, so nothing in it counts
                # (security review M2): restore the state from before it was
                # graded, and don't count the turn toward completion's minimum
                # interactions. A completion verdict from an earlier turn stays.
                state = state_before_turn
            else:
                state.interactions += 1
            try:
                _persist_session_state(state)
            except Exception:
                logger.exception("Session state persistence failed on guardrail block (best-effort)")
            blocked_blocks = [{"type": "text", "content": llm_output["message"]}]
            # Authoritative delivery over the stream. A guardrail redirect is a
            # shown message, not a failure — no error flag.
            _stream_final(session_id, llm_output=llm_output["message"], blocks=blocked_blocks,
                          session_name=session_name, llm_verdict=state.module_complete,
                          session_state=_session_state_view(state))
            return {
                "statusCode": 200,
                "headers": CORS_HEADERS,
                "body": json.dumps({
                    "session_name": session_name,
                    "llm_output": llm_output["message"],
                    "blocks": blocked_blocks,
                    "llm_verdict": state.module_complete,
                    "session_state": _session_state_view(state),
                }),
            }

        # A completion message was actually DELIVERED (llm_output is a string
        # here, having cleared the guardrail either normally or on the retry).
        # Latch the one-shot completion flag now, with its provenance: "generated"
        # when the first attempt cleared, "guardrail_retry" when the constrained
        # retry did. Only on the "complete" turn; post_completion keeps the
        # source set on the original completion turn.
        if mode == "complete":
            state.completion_message_sent = True
            state.completion_message_source = "guardrail_retry" if completion_retry_succeeded else "generated"
            # Congratulation delivered — clear the deferral (invariant: sent and
            # pending are mutually exclusive).
            state.completion_pending = False

        # Discuss concepts that appear in the student's message, but only on a
        # turn the evaluator judged correct or partly correct (security review
        # M2). Students can read the topic list, and pasting it used to count
        # every topic as discussed toward completion.
        answer_showed_understanding = evaluation is not None and (evaluation.correct or evaluation.partial)
        if message_content and state.module_concepts and answer_showed_understanding:
            student_concepts = [c for c in state.module_concepts if c.lower() in message_content.lower()]
            if student_concepts:
                state = discuss_concepts(state, student_concepts)

        # Assemble render blocks BEFORE persistence so they're saved with the AI
        # message (history reload). Figures/tables/formulas were already selected
        # before generation (so their descriptions could ground the text); reuse
        # that selection here to keep display and grounding perfectly aligned.
        try:
            from figure_selection import assemble_blocks
            blocks = assemble_blocks(llm_output, selected_figures, table_blocks, formula_blocks)
        except Exception:
            logger.exception("Block assembly failed, returning text-only blocks")
            blocks = [{"type": "text", "content": llm_output}]

        # Step 13: Persist state + history (best-effort) via the shared helper
        # so the normal and tutor paths behave identically (canonical-first,
        # block-aware, engagement-logged, ASYNC_RDS_PROJECTION-aware).
        _persist_t = time.perf_counter()
        _persist_turn(session_id, message_content, llm_output, blocks, user_email, course_id, module_id,
                      user_time_sent=turn_started_at, ai_time_sent=_utc_now_iso())

        # Count this as one processed turn (H1). `interactions` is the per-turn
        # counter the eval gate reads on the NEXT turn; it must increment whether
        # or not evaluation ran this turn, otherwise the gate never bootstraps.
        state.interactions += 1
        try:
            _persist_session_state(state)
        except Exception:
            logger.exception("Session state persistence failed (best-effort)")
        _timings["persist_ms"] = round((time.perf_counter() - _persist_t) * 1000, 2)

        # Latency breakdown for this turn (diagnostic). time_to_generation_ms is
        # everything before the model call (state/history loads + eval||retrieval
        # + prompt build); pair it with streaming.py's ttft_ms for the true
        # time-to-first-visible-token, and generation_ms for output-length cost.
        _timings["total_ms"] = round((time.perf_counter() - _t0) * 1000, 2)
        logger.info("Chatbot latency breakdown", extra={"event": "latency_breakdown", **_timings})

        # Step 14: Analytics (post-response)
        logger.info("Analytics", extra={"coverage": calculate_coverage(state), "mastery_concepts": len(calculate_mastery_profile(state))})

        # Authoritative delivery: stream the final blocks + metadata. On a slow
        # multi-image turn the POST below has likely already 504'd at API
        # Gateway's 29s cap, so the client renders from THIS terminal message.
        _stream_final(session_id, llm_output=llm_output, blocks=blocks,
                      session_name=session_name, llm_verdict=state.module_complete,
                      session_state=_session_state_view(state))

        # Structured HTTP response — best-effort ack (used when the turn finished
        # within 29s; ignored by the client on a timed-out slow turn).
        return {
            "statusCode": 200,
            "headers": CORS_HEADERS,
            "body": json.dumps({
                "session_name": session_name,
                "llm_output": llm_output,
                "blocks": blocks,
                "llm_verdict": state.module_complete,
                "session_state": _session_state_view(state),
            }),
        }

    except (psycopg2.OperationalError, psycopg2.InterfaceError):
        logger.exception("Database connection failure")
        _stream_final(session_id, error=True)
        return {"statusCode": 503, "headers": CORS_HEADERS, "body": json.dumps("Service temporarily unavailable")}
    except botocore.exceptions.ClientError as e:
        error_code = e.response.get("Error", {}).get("Code", "")
        if error_code in ("ServiceUnavailable", "InternalServerError", "ProvisionedThroughputExceededException"):
            logger.exception("AWS service unavailable")
            _stream_final(session_id, error=True)
            return {"statusCode": 503, "headers": CORS_HEADERS, "body": json.dumps("Service temporarily unavailable")}
        logger.exception("Unhandled AWS client error in chatbot V2 handler")
        _stream_final(session_id, error=True)
        return {"statusCode": 500, "headers": CORS_HEADERS, "body": json.dumps("Internal server error")}
    except Exception:
        logger.exception("Unhandled error in chatbot V2 handler")
        _stream_final(session_id, error=True)
        return {"statusCode": 500, "headers": CORS_HEADERS, "body": json.dumps("Internal server error")}
