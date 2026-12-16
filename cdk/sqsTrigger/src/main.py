import os
import json
import boto3
import psycopg2
import csv
import httpx
import time
from datetime import datetime
from aws_lambda_powertools import Logger
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

# Structured logging via Powertools
logger = Logger(service="sqs-trigger")

# X-Ray SDK: patch boto3 and httpx for distributed tracing
try:
    from aws_xray_sdk.core import xray_recorder, patch_all
    xray_recorder.configure(context_missing='LOG_ERROR')
    patch_all()
except ImportError:
    logger.warning("aws-xray-sdk not available, skipping X-Ray patching")
except Exception as exc:
    logger.warning(f"X-Ray SDK patching failed: {exc}")

# Environment variables
DB_SECRET_NAME = os.environ["SM_DB_CREDENTIALS"]
REGION = os.environ["REGION"]
CHATLOGS_BUCKET = os.environ["CHATLOGS_BUCKET"]
RDS_PROXY_ENDPOINT = os.environ["RDS_PROXY_ENDPOINT"]
APPSYNC_API_URL = os.environ["APPSYNC_API_URL"]

# AWS Clients
secrets_manager_client = boto3.client("secretsmanager")
s3_client = boto3.client("s3")

# Cached resources
connection = None
db_secret = None

# Security review L11: verify the RDS Proxy's certificate and host name, not just
# encrypt. The proxy presents an ACM certificate that chains to Amazon Trust
# Services roots, which this system bundle (Amazon Linux 2023 Lambda image)
# includes.
RDS_PROXY_CA_BUNDLE = "/etc/pki/tls/certs/ca-bundle.crt"


def get_secret():
    global db_secret
    if db_secret is None:
        try:
            response = secrets_manager_client.get_secret_value(SecretId=DB_SECRET_NAME)["SecretString"]
            db_secret = json.loads(response)
        except Exception as e:
            logger.error(f"Error fetching DB secret: {e}")
            raise
    return db_secret

def connect_to_db():
    global connection
    if connection is None or connection.closed:
        try:
            secret = get_secret()
            connection_params = {
                'dbname': secret["dbname"],
                'user': secret["username"],
                'password': secret["password"],
                'host': RDS_PROXY_ENDPOINT,
                'port': secret["port"],
                'sslmode': 'verify-full',
                'sslrootcert': RDS_PROXY_CA_BUNDLE,
            }
            connection_string = " ".join([f"{key}={value}" for key, value in connection_params.items()])
            connection = psycopg2.connect(connection_string)
            logger.info("Connected to the database!")
        except Exception as e:
            logger.error(f"Failed to connect to database: {e}")
            if connection:
                connection.rollback()
                connection.close()
            raise
    return connection


def query_chat_logs(course_id):
    """
    Queries the database to fetch chat logs for a given course_id.
    """
    connection = connect_to_db()
    if connection is None:
        error_message = "Database connection is unavailable."
        logger.error(error_message)
        raise Exception(error_message)

    try:
        cur = connection.cursor()
        query = """
            SELECT 
                u.user_id, 
                cm.module_name, 
                cc.concept_name, 
                s.session_id, 
                m.message_content AS message, 
                m.student_sent AS sent_by_student, 
                CASE 
                    WHEN sm.module_score = 100 THEN 'complete' 
                    ELSE 'incomplete' 
                END AS competency_status,
                m.time_sent AS timestamp
            FROM 
                "Messages" m
            JOIN 
                "Sessions" s ON m.session_id = s.session_id
            JOIN 
                "Student_Modules" sm ON s.student_module_id = sm.student_module_id
            JOIN 
                "Course_Modules" cm ON sm.course_module_id = cm.module_id
            JOIN 
                "Course_Concepts" cc ON cm.concept_id = cc.concept_id
            JOIN 
                "Enrolments" e ON sm.enrolment_id = e.enrolment_id
            JOIN 
                "Users" u ON e.user_id = u.user_id
            WHERE 
                cc.course_id = %s
            ORDER BY 
                u.user_id, cm.module_name, s.session_id, m.time_sent;
        """
        cur.execute(query, (course_id,))
        results = cur.fetchall()
        logger.info(f"Fetched {len(results)} chat log records for course_id: {course_id}.")
        cur.close()
        return results
    except Exception as e:
        if cur:
            cur.close()
        connection.rollback()
        logger.error(f"Error querying chat logs for course_id {course_id}: {e}")
        raise


# A cell starting with one of these is read as a formula by Excel, LibreOffice
# and Google Sheets (=HYPERLINK(...), +cmd|..., @SUM(...)). Tab and carriage
# return are on OWASP's list because some importers strip them and then see one
# of the others.
_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


def neutralize_formula(value):
    """Prefix a text cell that would start a formula with ' so it stays text.

    Student messages and module/concept names are free text, and the export is
    opened by instructors in spreadsheet apps. Non-text cells (booleans,
    timestamps, ids) are returned unchanged.
    """
    if isinstance(value, str) and value.startswith(_FORMULA_PREFIXES):
        return "'" + value
    return value


def write_to_csv(data, course_id, instructor_email):
    """
    Writes the queried data to a CSV file.
    """
    timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    file_name = f"{timestamp}.csv"
    file_dir = f"/tmp/{course_id}/{instructor_email}"
    file_path = f"{file_dir}/{file_name}"

    try:
        # Ensure the directory exists (including nested directories)
        os.makedirs(file_dir, exist_ok=True)

        # Write the data to the CSV file.
        # encoding="utf-8-sig" forces UTF-8 (independent of the Lambda locale) and
        # prepends a BOM so spreadsheet apps (notably Excel) auto-detect UTF-8 instead
        # of falling back to a legacy ANSI/Windows-1252 code page. Without it, multibyte
        # characters like "Pâtisserie" or "68°F" render as mojibake ("PÃ¢tisserie", "68Â°F").
        with open(file_path, mode="w", newline="", encoding="utf-8-sig") as file:
            writer = csv.writer(file)
            writer.writerow([
                "user_id", "module_name", "concept_name", "session_id", 
                "message", "sent_by_student", "competency_status", "timestamp"
            ])
            writer.writerows([neutralize_formula(cell) for cell in row] for row in data)

        logger.info(f"CSV file created successfully: {file_path}")
        return file_path, file_name
    except Exception as e:
        logger.error(f"Error writing to CSV file {file_name}: {e}")
        raise


def remove_local_file(file_path):
    """Delete the CSV from /tmp once it is in S3 (or the job failed).

    /tmp outlives the invocation in a warm container, so without this every
    export of every course's student messages stayed on the worker's disk.
    """
    if not file_path:
        return
    try:
        os.remove(file_path)
    except FileNotFoundError:
        pass
    except OSError:
        logger.warning("Could not remove the local CSV copy", extra={"file_path": file_path})


def upload_to_s3(file_path, course_id, instructor_email, file_name):
    """
    Uploads the file to S3 with the specified path.
    """
    # Construct the S3 key (path in the bucket)
    s3_key = f"{course_id}/{instructor_email}/{file_name}"

    try:
        s3_client.upload_file(file_path, CHATLOGS_BUCKET, s3_key)
        logger.info(f"File uploaded successfully to S3: s3://{CHATLOGS_BUCKET}/{s3_key}")
        return f"s3://{CHATLOGS_BUCKET}/{s3_key}"
    except Exception as e:
        logger.error(f"Error uploading file to S3: {e}")
        raise

def update_completion_status(course_id, instructor_email, request_id):
    """
    Updates the completion status to True in the chatlogs_notifications table.
    """
    connection = connect_to_db()
    if connection is None:
        error_message = "Database connection is unavailable."
        logger.error(error_message)
        raise Exception(error_message)

    try:
        cur = connection.cursor()
        update_query = """
            UPDATE chatlogs_notifications
            SET completion = TRUE
            WHERE course_id = %s AND instructor_email = %s AND request_id = %s;
        """
        cur.execute(update_query, (course_id, instructor_email, request_id))
        connection.commit()
        cur.close()
        logger.info(f"Completion status updated for course_id: {course_id}, instructor_email: {instructor_email}, request_id: {request_id}.")
    except Exception as e:
        if cur:
            cur.close()
        connection.rollback()
        logger.error(f"Error updating completion status for course_id {course_id}, instructor_email {instructor_email}, request_id {request_id}: {e}")
        raise


def _signed_headers(url, body, credentials=None):
    """SigV4-sign an AppSync request with this Lambda's IAM role.

    sendNotification is IAM-only (@aws_iam in the schema), so only principals
    granted appsync:GraphQL on it can publish. The signature covers the exact
    body bytes, so the caller must send `body` unchanged.
    """
    if credentials is None:
        credentials = boto3.Session().get_credentials()
    region = os.environ.get("AWS_REGION") or REGION
    request = AWSRequest(method="POST", url=url, data=body, headers={"Content-Type": "application/json"})
    SigV4Auth(credentials, "appsync", region).add_auth(request)
    return dict(request.headers.items())


def invoke_event_notification(request_id, message="Chat logs successfully uploaded"):
    try:
        query = """
        mutation sendNotification($message: String!, $request_id: String!) {
            sendNotification(message: $message, request_id: $request_id) {
                message
                request_id
            }
        }
        """
        payload = {
            "query": query,
            "variables": {
                "message": message,
                "request_id": request_id,
            }
        }
        body = json.dumps(payload)
        headers = _signed_headers(APPSYNC_API_URL, body)

        # Delay to ensure client subscribes before mutation is sent 
        time.sleep(1)

        # Send the request to AppSync
        with httpx.Client() as client:
            response = client.post(APPSYNC_API_URL, headers=headers, content=body)
            response_data = response.json()

            logger.info("AppSync responded", extra={"status_code": response.status_code})

            if response.status_code != 200 or "errors" in response_data:
                logger.error(f"Failed to send notification to AppSync: {response_data}")
                raise Exception(f"Failed to send notification: {response_data}")

            logger.info("Notification sent successfully")
    except Exception as e:
        logger.error(f"Error invoking AppSync notification: {e}")
        raise


@logger.inject_lambda_context(clear_state=True)
def handler(event, context):
    # Daily EventBridge keep-warm ping (cdk/lib/warmup.ts): return before any
    # I/O so the function is never idle long enough to go Inactive.
    if event.get("warmup"):
        logger.info("Warm-up ping")
        return {"warmup": True}

    if "Records" not in event:
        logger.error("Invalid event format: missing 'Records'.")
        raise ValueError("Event does not contain 'Records'.")

    for record in event["Records"]:
        message_body = json.loads(record["body"])
        course_id = message_body.get("course_id")
        instructor_email = message_body.get("instructor_email")
        request_id = message_body.get("request_id")

        if not course_id or not instructor_email or not request_id:
            # A malformed message can't be fixed by retrying — drop it (the
            # queue's redrive policy would only DLQ an unprocessable body).
            logger.error("Missing required parameters: course_id or instructor_email or request_id.")
            continue

        # Append request-scoped correlation keys
        logger.append_keys(course_id=course_id, request_id=request_id)

        csv_path = None
        try:
            chat_logs = query_chat_logs(course_id)
            logger.info("Retrieved chat logs")
            csv_path, csv_name = write_to_csv(chat_logs, course_id, instructor_email)
            logger.info("Generated CSV file")
            s3_uri = upload_to_s3(csv_path, course_id, instructor_email, csv_name)
            logger.info(f"Uploaded to S3: {s3_uri}")
            update_completion_status(course_id, instructor_email, request_id)
            logger.info("Updated completion status")
            invoke_event_notification(request_id, message=f"Chat logs uploaded to {s3_uri}")
            logger.info("Sent notification successfully")
        except Exception:
            # Re-raise (do NOT swallow) so the SQS message is retried and, after
            # maxReceiveCount, lands in the DLQ. Previously a swallowed error here
            # returned success, so the message was deleted and the instructor's
            # Export button was left with no completion signal and no trace.
            logger.exception("Failed to process chat-log export message")
            raise
        finally:
            remove_local_file(csv_path)

    return {"statusCode": 200, "body": json.dumps({"message": "Processing completed successfully."})}
