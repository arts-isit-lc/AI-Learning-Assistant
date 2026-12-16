import os
import json
import boto3
import psycopg2
from aws_lambda_powertools import Logger
from instructor_access import authorize_instructor, denied_response

logger = Logger()

s3 = boto3.client('s3')
secrets_manager_client = boto3.client('secretsmanager')
BUCKET = os.environ["BUCKET"]
DB_SECRET_NAME = os.environ["SM_DB_CREDENTIALS"]
RDS_PROXY_ENDPOINT = os.environ["RDS_PROXY_ENDPOINT"]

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

    Used only for the instructor access check: this Lambda deletes S3 objects,
    so it must confirm the caller teaches the course first.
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

@logger.inject_lambda_context
def lambda_handler(event, context):
    query_params = event.get("queryStringParameters", {})
    course_id = query_params.get("course_id", "")
    module_id = query_params.get("module_id", "")

    if not course_id or not module_id:
        logger.error("Missing required parameters", extra={
            "course_id": course_id,
            "module_id": module_id
        })
        return {
            'statusCode': 400,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps("Missing required parameters: course_id, or module_id")
        }

    # The authorizer only proves "is an instructor"; check they teach this course
    # and that the module belongs to it before deleting its objects. The frontend
    # calls this BEFORE delete_module, so the module row still exists here.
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
            'body': json.dumps("Internal server error")
        }
    if denied:
        logger.warning("Instructor access denied", extra={"course_id": course_id, "module_id": module_id, "status": denied})
        return denied_response(denied)

    try:
        # V2 objects are keyed under courses/{course_id}/{module_id}/... (the
        # pre-V2 layout was {course_id}/{module_id}/..., which no longer exists).
        module_prefix = f"courses/{course_id}/{module_id}/"

        objects_to_delete = []
        continuation_token = None
        
        # Fetch all objects in the module directory, handling pagination
        while True:
            if continuation_token:
                response = s3.list_objects_v2(
                    Bucket=BUCKET, 
                    Prefix=module_prefix, 
                    ContinuationToken=continuation_token
                )
            else:
                response = s3.list_objects_v2(Bucket=BUCKET, Prefix=module_prefix)

            if 'Contents' in response:
                objects_to_delete.extend([{'Key': obj['Key']} for obj in response['Contents']])
            
            # Check if there's more data to fetch
            if response.get('IsTruncated'):
                continuation_token = response.get('NextContinuationToken')
            else:
                break

        if objects_to_delete:
            # Delete all objects in the module directory
            delete_response = s3.delete_objects(
                Bucket=BUCKET,
                Delete={'Objects': objects_to_delete}
            )
            logger.info("Deleted module objects", extra={"deleted": len(delete_response.get("Deleted", []) or []), "errors": len(delete_response.get("Errors", []) or [])})
            return {
                'statusCode': 200,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': json.dumps(f"Deleted module directory: {module_prefix}")
            }
        else:
            logger.info(f"No objects found in module directory: {module_prefix}")
            return {
                'statusCode': 200,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': json.dumps(f"No objects found in module directory: {module_prefix}")
            }

    except Exception as e:
        logger.exception(f"Error deleting module directory: {e}")
        return {
            'statusCode': 500,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps("Internal server error")
        }