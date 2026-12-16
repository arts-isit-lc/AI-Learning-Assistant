import os
import re
import json
import uuid
import boto3
import psycopg2
from botocore.config import Config
from aws_lambda_powertools import Logger
from instructor_access import authorize_instructor, denied_response

BUCKET = os.environ["BUCKET"]
REGION = os.environ["REGION"]
DB_SECRET_NAME = os.environ.get("SM_DB_CREDENTIALS")
RDS_PROXY_ENDPOINT = os.environ.get("RDS_PROXY_ENDPOINT")

s3 = boto3.client(
    "s3",
    endpoint_url=f"https://s3.{REGION}.amazonaws.com",
    config=Config(
        s3={"addressing_style": "virtual"}, region_name=REGION, signature_version="s3v4"
    ),
)
logger = Logger(service="generate-presigned-url")

# Security review L4. A presigned PUT can't limit size, so uploads are presigned
# POSTs whose policy caps the body at the ingestion pipeline's own limit
# (multimodal_rag_v2/ingestion/exceptions.py FileSizeExceededError.MAX_SIZE_MB).
MAX_UPLOAD_BYTES = 200 * 1024 * 1024
UPLOAD_URL_SECONDS = 300
# The display name is stored and shown, never used in the key. Same limit as
# lambda/lib/inputLimits.js FILE_NAME_MAX.
MAX_FILE_NAME_CHARS = 255
_CONTROL_CHARACTERS = re.compile(r"[\x00-\x1f\x7f]")


# Security review L11: verify the RDS Proxy's certificate and host name, not just
# encrypt. The proxy presents an ACM certificate that chains to Amazon Trust
# Services roots, which this system bundle (Amazon Linux 2023 Lambda image)
# includes.
RDS_PROXY_CA_BUNDLE = "/etc/pki/tls/certs/ca-bundle.crt"


def _canonical_id(value):
    """The lower-case canonical UUID, or None. Keys are built from this form so
    an id written differently (upper case, braces, urn:uuid:) can't yield a
    second key for the same module."""
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        return None

# Cached DB resources
secrets_manager_client = boto3.client("secretsmanager")
connection = None
db_secret = None


def get_secret():
    global db_secret
    if not db_secret:
        response = secrets_manager_client.get_secret_value(SecretId=DB_SECRET_NAME)["SecretString"]
        db_secret = json.loads(response)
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
        except Exception:
            logger.exception("Failed to connect to database")
            if connection:
                connection.rollback()
                connection.close()
            raise
    return connection


def upsert_file_record(module_id, file_name, file_type):
    """Create or update a Module_Files record and return the file_id.

    Sets processing_status to 'pending' and resets content_hash/chunk_count/last_processed_at
    on re-upload so the ingestion pipeline treats it as a fresh file.
    """
    conn = connect_to_db()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                INSERT INTO "Module_Files" (module_id, filename, filetype, processing_status, time_uploaded)
                VALUES (%s, %s, %s, 'pending', NOW())
                ON CONFLICT (module_id, filename, filetype)
                DO UPDATE SET processing_status = 'pending', time_uploaded = NOW(),
                             content_hash = NULL, chunk_count = NULL, last_processed_at = NULL
                RETURNING file_id;
            """, (module_id, file_name, file_type))
            result = cur.fetchone()
            conn.commit()
            return str(result[0])
    except Exception:
        conn.rollback()
        logger.exception("Failed to upsert file record")
        raise


def update_file_record_filepath(file_id, filepath):
    """Persist the canonical S3 key for a file so reads use it directly.

    The retrieval/read paths prefer Module_Files.filepath over reconstructing
    the key, so this must be written on every upload.
    """
    conn = connect_to_db()
    try:
        with conn.cursor() as cur:
            cur.execute(
                'UPDATE "Module_Files" SET filepath = %s WHERE file_id = %s;',
                (filepath, file_id),
            )
            conn.commit()
    except Exception:
        conn.rollback()
        logger.exception("Failed to update file record filepath")
        raise


# No log_event: the event's headers carry the caller's bearer token.
@logger.inject_lambda_context
def lambda_handler(event, context):
    # Use .get() to safely extract query string parameters
    query_params = event.get("queryStringParameters", {})

    if not query_params:
        return {
            'statusCode': 400,
            'body': json.dumps('Missing queries to generate pre-signed URL')
        }

    course_id = query_params.get("course_id", "")
    module_id = query_params.get("module_id", "")
    file_type = query_params.get("file_type", "")
    file_name = query_params.get("file_name", "")

    if not course_id:
        return {
            'statusCode': 400,
            'body': json.dumps('Missing required parameter: course_id')
        }

    if not module_id:
        return {
            'statusCode': 400,
            'body': json.dumps('Missing required parameter: module_id')
        }

    if not file_name:
        return {
            'statusCode': 400,
            'body': json.dumps('Missing required parameter: file_name')
        }

    if len(file_name) > MAX_FILE_NAME_CHARS or _CONTROL_CHARACTERS.search(file_name):
        return {
            'statusCode': 400,
            'body': json.dumps('Invalid file_name')
        }

    # Allowed file types for documents with their corresponding MIME types
    allowed_document_types = {
        "pdf": "application/pdf",
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "txt": "text/plain",
        "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xps": "application/oxps",
        "mobi": "application/x-mobipocket-ebook",
        "cbz": "application/vnd.comicbook+zip",
        # V2 multimodal pipeline additions
        "html": "text/html",
        "htm": "text/html",
        "tex": "application/x-tex",
        "latex": "application/x-latex",
        "csv": "text/csv",
        "json": "application/json",
        # V2 image adapter support
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "gif": "image/gif",
        "tiff": "image/tiff",
        "tif": "image/tiff",
        "bmp": "image/bmp",
        "webp": "image/webp",
    }

    if file_type in allowed_document_types:
        # content_type validated here; the S3 key is built after the DB upsert
        # so it can use the canonical UUID file_id as the object identifier.
        content_type = allowed_document_types[file_type]
    else:
        return {
            'statusCode': 400,
            'body': json.dumps('Unsupported file type')
        }

    # The authorizer only proves "is an instructor"; check they teach this course
    # and that the module belongs to it before handing out an upload URL. This
    # needs the database, so it fails closed when the DB isn't configured.
    try:
        if not (DB_SECRET_NAME and RDS_PROXY_ENDPOINT):
            raise RuntimeError("Database is not configured; cannot authorize the upload")
        denied = authorize_instructor(connect_to_db(), event, course_id, module_id)
    except Exception:
        logger.exception("Instructor access check failed")
        return {
            'statusCode': 500,
            'body': json.dumps('Internal server error')
        }
    if denied:
        logger.warning("Instructor access denied", extra={"course_id": course_id, "module_id": module_id, "status": denied})
        return denied_response(denied)

    logger.info("Generating presigned URL", extra={
        "course_id": course_id,
        "module_id": module_id,
        "file_type": file_type,
        "file_name": file_name,
    })

    # authorize_instructor accepted both ids as UUIDs; build the key from their
    # canonical form.
    course_key = _canonical_id(course_id)
    module_key = _canonical_id(module_id)
    if not (course_key and module_key):
        return {
            'statusCode': 400,
            'body': json.dumps('Invalid course_id or module_id')
        }

    # The S3 key is courses/{course_id}/{module_id}/{file_id}.{file_type}. The
    # canonical UUID file_id propagates unchanged through ingestion -> IR ->
    # enrichment -> retrieval_units and matches
    # Module_File_References.referenced_file_id. Without a file_id there is no
    # upload: the old fallback keyed the object by the caller's file_name.
    try:
        file_id = upsert_file_record(module_id, file_name, file_type)
        logger.info("File record upserted", extra={"file_id": file_id})
    except Exception:
        logger.exception("DB upsert failed; no upload URL issued")
        return {
            'statusCode': 500,
            'body': json.dumps('Internal server error')
        }

    key = f"courses/{course_key}/{module_key}/{file_id}.{file_type}"
    try:
        update_file_record_filepath(file_id, key)
    except Exception:
        logger.exception("Failed to persist filepath, continuing")

    try:
        upload = s3.generate_presigned_post(
            Bucket=BUCKET,
            Key=key,
            Fields={"Content-Type": content_type},
            Conditions=[
                {"Content-Type": content_type},
                ["content-length-range", 1, MAX_UPLOAD_BYTES],
            ],
            ExpiresIn=UPLOAD_URL_SECONDS,
        )

        response_body = {
            "upload": {"url": upload["url"], "fields": upload["fields"]},
            "content_type": content_type,
            "file_id": file_id,
            "max_bytes": MAX_UPLOAD_BYTES,
        }

        return {
            "statusCode": 200,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            "body": json.dumps(response_body),
        }

    except Exception:
        logger.exception("Error generating presigned URL")
        return {
            'statusCode': 500,
            'body': json.dumps('Internal server error')
        }
