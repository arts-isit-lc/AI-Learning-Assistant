import os
import json
import re
from urllib.parse import quote
import boto3
from botocore.config import Config
import psycopg2
from aws_lambda_powertools import Logger
from instructor_access import authorize_instructor, denied_response

logger = Logger()

# Environment variables
REGION = os.environ["REGION"]
BUCKET = os.environ["BUCKET"]
DB_SECRET_NAME = os.environ["SM_DB_CREDENTIALS"]
RDS_PROXY_ENDPOINT = os.environ["RDS_PROXY_ENDPOINT"]

# AWS Clients
secrets_manager_client = boto3.client('secretsmanager')

s3 = boto3.client(
    "s3",
    endpoint_url=f"https://s3.{REGION}.amazonaws.com",
    config=Config(
        s3={"addressing_style": "virtual"}, region_name=REGION, signature_version="s3v4"
    ),
)

# Global variables for caching
connection = None
db_secret = None

# Security review L11: verify the RDS Proxy's certificate and host name, not just
# encrypt. The proxy presents an ACM certificate that chains to Amazon Trust
# Services roots, which this system bundle (Amazon Linux 2023 Lambda image)
# includes.
RDS_PROXY_CA_BUNDLE = "/etc/pki/tls/certs/ca-bundle.crt"


def get_secret(secret_name):
    global db_secret
    if db_secret is None:
        try:
            response = secrets_manager_client.get_secret_value(SecretId=secret_name)["SecretString"]
            db_secret = json.loads(response)
        except json.JSONDecodeError as e:
            logger.error(f"Failed to decode JSON for secret: {e}")
            raise ValueError("Secret is not properly formatted as JSON.")
        except Exception as e:
            logger.error(f"Error fetching secret: {e}")
            raise
    return db_secret

def connect_to_db():
    global connection
    if connection is None or connection.closed:
        try:
            secret = get_secret(DB_SECRET_NAME)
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

def list_files_in_s3_prefix(bucket, prefix):
    files = []
    continuation_token = None

    # Fetch all objects in the module directory, handling pagination
    while True:
        if continuation_token:
            result = s3.list_objects_v2(
                Bucket=bucket, 
                Prefix=prefix, 
                ContinuationToken=continuation_token
            )
        else:
            result = s3.list_objects_v2(Bucket=bucket, Prefix=prefix)

        if 'Contents' in result:
            for obj in result['Contents']:
                files.append(obj['Key'].replace(prefix, ''))

        # Check if there's more data to fetch
        if result.get('IsTruncated'):
            continuation_token = result.get('NextContinuationToken')
        else:
            break

    return files

# Uploaded files are served from the bucket's S3 domain. An HTML upload opened
# from its presigned URL would render as a live page at an AWS address (useful
# for phishing), so active documents are signed as downloads instead.
ACTIVE_DOCUMENT_EXTENSIONS = {"html", "htm", "xhtml", "xht", "svg", "xml"}


def attachment_disposition(file_name):
    """Content-Disposition with an ASCII fallback and the RFC 5987 UTF-8 name."""
    name = re.sub(r'[\r\n"\\]', "_", str(file_name or "download"))
    ascii_name = re.sub(r"[^A-Za-z0-9._ -]", "_", name)
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name, safe='')}"


def download_overrides(key, download_name=None):
    """Extra get_object params: none, or a forced download for active documents."""
    base_name = key.rsplit("/", 1)[-1]
    _, dot, extension = base_name.rpartition(".")
    if not dot or extension.lower() not in ACTIVE_DOCUMENT_EXTENSIONS:
        return {}
    return {
        "ResponseContentDisposition": attachment_disposition(download_name or base_name),
        "ResponseContentType": "application/octet-stream",
    }


def generate_presigned_url(bucket, key, download_name=None):
    try:
        return s3.generate_presigned_url(
            ClientMethod="get_object",
            Params={"Bucket": bucket, "Key": key, **download_overrides(key, download_name)},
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
    module_id = query_params.get("module_id", "")

    if not course_id or not module_id:
        logger.error("Missing required parameters", extra={
            "course_id": course_id,
            "module_id": module_id,
        })
        return {
            'statusCode': 400,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps('Missing required parameters: course_id, or module_id')
        }

    # The authorizer only proves "is an instructor"; check they teach this course
    # and that the module belongs to it before listing or signing anything.
    try:
        denied = authorize_instructor(connect_to_db(), event, course_id, module_id)
    except Exception:
        logger.exception("Instructor access check failed")
        return {
            'statusCode': 500,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps('Internal server error')
        }
    if denied:
        logger.warning("Instructor access denied", extra={"course_id": course_id, "module_id": module_id, "status": denied})
        return denied_response(denied)

    try:
        document_prefix = f"courses/{course_id}/{module_id}/"

        # S3 objects are keyed by the canonical UUID file_id ("{file_id}.{ext}")
        # since the cross-module-file-referencing change. IR artifacts
        # ("{course}/{module}/{file_id}/...") and images ("images/...") live under
        # different prefixes, so this lists only the raw uploaded files.
        document_files = list_files_in_s3_prefix(BUCKET, document_prefix)

        # Batch-load file metadata keyed by the UUID file_id, so the UUID-named S3
        # objects can be mapped back to their human filename + metadata.
        connection = connect_to_db()
        cur = connection.cursor()
        cur.execute(
            'SELECT file_id, filename, filetype, metadata FROM "Module_Files" WHERE module_id = %s;',
            (module_id,)
        )
        by_file_id = {
            str(file_id): (filename, filetype, metadata)
            for file_id, filename, filetype, metadata in cur.fetchall()
        }
        cur.close()

        # Build the response keyed by the human "{filename}.{filetype}" (the UI
        # displays this key) with a presigned URL for the actual UUID-keyed object.
        document_files_urls = {}
        for object_name in document_files:
            file_id = object_name.rsplit(".", 1)[0]  # strip extension -> UUID stem
            row = by_file_id.get(file_id)
            presigned_url = generate_presigned_url(
                BUCKET,
                f"{document_prefix}{object_name}",
                download_name=f"{row[0]}.{row[1]}" if row else None,
            )
            if row:
                filename, filetype, metadata = row
                # Surface the canonical file_id inside metadata — the UI reads
                # fileData.metadata.file_id for delete + topic operations.
                if isinstance(metadata, dict):
                    metadata = {**metadata, "file_id": file_id}
                document_files_urls[f"{filename}.{filetype}"] = {
                    "url": presigned_url,
                    "metadata": metadata,
                }
            else:
                # S3 object with no matching Module_Files row (orphan): surface it
                # by its raw key so it stays visible, but without metadata.
                logger.warning(
                    "Orphan S3 object (no Module_Files row) — shown under its raw UUID key",
                    extra={"object_name": object_name, "stem": file_id},
                )
                document_files_urls[object_name] = {"url": presigned_url, "metadata": None}

        logger.info("Presigned URLs and metadata generated successfully", extra={
            "file_count": len(document_files_urls),
        })

        return {
            'statusCode': 200,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps({
                'document_files': document_files_urls
            })
        }
    except Exception as e:
        logger.exception(f"Error generating presigned URLs or retrieving metadata: {e}")
        return {
            'statusCode': 500,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps('Internal server error')
        }