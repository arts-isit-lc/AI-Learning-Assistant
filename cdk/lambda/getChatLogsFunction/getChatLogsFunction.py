import os
import json
import boto3
import psycopg2
from botocore.config import Config
from aws_lambda_powertools import Logger
from instructor_access import authorize_instructor, caller_email, denied_response

logger = Logger()

# Environment variables
REGION = os.environ["REGION"]
BUCKET = os.environ["BUCKET"]
DB_SECRET_NAME = os.environ["SM_DB_CREDENTIALS"]
RDS_PROXY_ENDPOINT = os.environ["RDS_PROXY_ENDPOINT"]

secrets_manager_client = boto3.client("secretsmanager")

# Cached across warm invocations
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
        response = secrets_manager_client.get_secret_value(SecretId=DB_SECRET_NAME)["SecretString"]
        db_secret = json.loads(response)
    return db_secret


def connect_to_db():
    """Connect through the RDS proxy (same pattern as getFilesFunction).

    Used only for the instructor access check: chat logs hold every student
    message in the course, so the caller must currently teach it.
    """
    global connection
    if connection is None or connection.closed:
        secret = get_secret()
        connection = psycopg2.connect(
            dbname=secret["dbname"],
            user=secret["username"],
            password=secret["password"],
            host=RDS_PROXY_ENDPOINT,
            port=secret["port"],
            sslmode="verify-full",
            sslrootcert=RDS_PROXY_CA_BUNDLE,
        )
    return connection

# AWS Clients
s3 = boto3.client(
    "s3",
    endpoint_url=f"https://s3.{REGION}.amazonaws.com",
    config=Config(s3={"addressing_style": "virtual"}, region_name=REGION, signature_version="s3v4"),
)

def list_files_in_s3_prefix(bucket, prefix):
    files = []
    continuation_token = None

    # Fetch all objects in the directory, handling pagination
    while True:
        if continuation_token:
            result = s3.list_objects_v2(
                Bucket=bucket,
                Prefix=prefix,
                ContinuationToken=continuation_token
            )
        else:
            result = s3.list_objects_v2(Bucket=bucket, Prefix=prefix)

        if "Contents" in result:
            for obj in result["Contents"]:
                files.append(obj["Key"].replace(prefix, ""))

        # Check if there's more data to fetch
        if result.get("IsTruncated"):
            continuation_token = result.get("NextContinuationToken")
        else:
            break

    # **Sort files in reverse order (most recent first)**
    files.sort(reverse=True)

    return files

def generate_presigned_url(bucket, key):
    try:
        return s3.generate_presigned_url(
            ClientMethod="get_object",
            Params={"Bucket": bucket, "Key": key},
            ExpiresIn=300,
            HttpMethod="GET",
        )
    except Exception as e:
        logger.exception(f"Error generating presigned URL for {key}: {e}")
        return None

@logger.inject_lambda_context
def lambda_handler(event, context):
    query_params = event.get("queryStringParameters", {})

    course_id = query_params.get("course_id", "")
    instructor_email = query_params.get("instructor_email", "")

    if not course_id or not instructor_email:
        logger.error("Missing required parameters", extra={"course_id": course_id, "instructor_email": instructor_email})
        return {
            "statusCode": 400,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            "body": json.dumps("Missing required parameters: course_id or instructor_email"),
        }

    # Exports are stored per instructor ({course_id}/{instructor_email}/), so the
    # email must be the caller's own: the authorizer's, never a different one
    # from the query string. The caller must also still teach the course, so an
    # instructor whose access was removed can't download earlier exports.
    caller = caller_email(event)
    if caller and instructor_email.strip().lower() != caller:
        logger.warning("instructor_email does not match the caller", extra={"course_id": course_id})
        return denied_response(403)
    try:
        denied = authorize_instructor(connect_to_db(), event, course_id)
    except Exception:
        logger.exception("Instructor access check failed")
        return {
            "statusCode": 500,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            "body": json.dumps("Internal server error"),
        }
    if denied:
        logger.warning("Instructor access denied", extra={"course_id": course_id, "status": denied})
        return denied_response(denied)

    try:
        log_prefix = f"{course_id}/{caller}/"

        log_files = list_files_in_s3_prefix(BUCKET, log_prefix)

        # Generate presigned URLs for logs
        log_files_urls = {file_name: generate_presigned_url(BUCKET, f"{log_prefix}{file_name}") for file_name in log_files}

        logger.info("Presigned URLs generated successfully", extra={"log_files": log_files_urls})

        return {
            "statusCode": 200,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            "body": json.dumps({"log_files": log_files_urls}),
        }
    except Exception as e:
        logger.exception(f"Error generating presigned URLs for chat logs: {e}")
        return {
            "statusCode": 500,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            "body": json.dumps("Internal server error"),
        }