"""Ingestion Lambda handler.

Triggered by S3 ObjectCreated events. Parses uploaded course materials into
a DocumentIR and persists it to the IR bucket.

Flow: S3 event → parse key → download file → AdapterRegistry → IRBuilder → IRPersistence
"""

from __future__ import annotations

import json
import os
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from typing import Any

# X-Ray bootstrap block (before other module-level code)
_xray_available = False
try:
    from aws_xray_sdk.core import patch_all, xray_recorder

    xray_recorder.configure(context_missing="LOG_ERROR")
    patch_all()
    _xray_available = True
except Exception as e:
    print(f"X-Ray initialization failed (non-critical): {e}")
    xray_recorder = None  # type: ignore[assignment]

import boto3
from aws_lambda_powertools import Logger

from ..models.data_models import FileMetadata
from ..persistence.ir_persistence import IRPersistence
from ..persistence.processing_status import mark_failed, set_processing_status
from .adapter_registry import AdapterRegistry
from .adapters.csv_adapter import CsvAdapter
from .adapters.docx_adapter import DocxAdapter
from .adapters.html_adapter import HtmlAdapter
from .adapters.image_adapter import ImageAdapter
from .adapters.json_adapter import JsonAdapter
from .adapters.latex_adapter import LatexAdapter
from .adapters.pdf_adapter import PdfAdapter
from .adapters.pptx_adapter import PptxAdapter
from .exceptions import (
    ExtractionFailureError,
    FileSizeExceededError,
    PageLimitExceededError,
    UnsupportedFormatError,
)
from .ir_builder import IRBuilder
from .s3_key import parse_s3_key

logger = Logger(service="multimodal-rag-ingestion", log_uncaught_exceptions=True)

# Environment variables
IR_BUCKET_NAME = os.environ.get("IR_BUCKET_NAME", "ir-bucket")
SOURCE_BUCKET_NAME = os.environ.get("SOURCE_BUCKET_NAME", "")
ENRICHMENT_QUEUE_URL = os.environ.get("ENRICHMENT_QUEUE_URL", "")

# Initialize AWS clients
_s3_client = boto3.client("s3")
_sqs_client = boto3.client("sqs")

# Initialize components
_registry = AdapterRegistry()
_registry.register(["pdf"], PdfAdapter())
_registry.register(["pptx"], PptxAdapter())
_registry.register(["docx"], DocxAdapter())
_registry.register(["html", "htm"], HtmlAdapter())
_registry.register(
    ["png", "jpeg", "jpg", "gif", "tiff", "tif", "bmp", "webp"], ImageAdapter()
)
_registry.register(["tex", "latex"], LatexAdapter())
_registry.register(["csv"], CsvAdapter())
_registry.register(["json"], JsonAdapter())

_ir_builder = IRBuilder()
_ir_persistence = IRPersistence(bucket_name=IR_BUCKET_NAME, s3_client=_s3_client)


_parse_s3_key = parse_s3_key


def _get_file_extension(filename: str) -> str:
    """Extract the file extension (without dot, lowercase)."""
    _, ext = os.path.splitext(filename)
    return ext.lstrip(".").lower()


# Parallel image uploads: one at a time, 710 images took ~27 s
# (CLAUDE_HISTORY.md, 2026-12-15). The boto3 client is thread-safe.
_IMAGE_UPLOAD_CONCURRENCY = 8


def _upload_images_to_s3(document_ir, course_id: str, module_id: str) -> None:
    """Upload extracted images to S3 and store the S3 key in element metadata.

    Images are stored at: images/{course_id}/{module_id}/{element_id}.png
    The S3 key is added to element.metadata["image_s3_key"] so the enrichment
    pipeline can pass it through to retrieval_units for image escalation.
    Uploads run _IMAGE_UPLOAD_CONCURRENCY at a time; each task touches only
    its own element.

    Best-effort: logs failures per image but continues processing.
    """
    from ..models.data_models import ElementType

    images = [
        element for element in document_ir.elements
        if element.element_type == ElementType.IMAGE and isinstance(element.content, bytes)
    ]

    def upload(element) -> bool:
        s3_key = f"images/{course_id}/{module_id}/{element.element_id}.png"
        try:
            _s3_client.put_object(
                Bucket=IR_BUCKET_NAME,
                Key=s3_key,
                Body=element.content,
                ContentType="image/png",
            )
        except Exception:
            logger.warning(
                "Failed to upload image to S3, continuing",
                extra={"element_id": element.element_id, "s3_key": s3_key},
            )
            return False
        element.metadata["image_s3_key"] = f"s3://{IR_BUCKET_NAME}/{s3_key}"
        # The S3 object is now the image's only copy: the IR stores this key
        # instead of base64 bytes, and enrichment fetches the image only if
        # it describes it. Releasing the bytes here keeps an image-heavy
        # document from holding every image until the IR is persisted
        # (CLAUDE_HISTORY.md, 2026-12-15).
        element.content = b""
        return True

    image_count = 0
    if images:
        with ThreadPoolExecutor(max_workers=min(_IMAGE_UPLOAD_CONCURRENCY, len(images))) as pool:
            image_count = sum(pool.map(upload, images))

    if image_count > 0:
        logger.info(
            "Images uploaded to S3",
            extra={"image_count": image_count, "failed_count": len(images) - image_count},
        )
    else:
        logger.info("No image elements found in document IR")


def _build_response(status_code: int, body: dict[str, Any]) -> dict[str, Any]:
    """Build a Lambda response dict."""
    return {
        "statusCode": status_code,
        "body": body,
    }


@logger.inject_lambda_context(clear_state=True)
def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    """Ingestion Lambda handler.

    Processes S3 ObjectCreated events by parsing uploaded course materials
    into DocumentIR and persisting to the IR bucket.

    Args:
        event: S3 ObjectCreated event payload.
        context: Lambda context object.

    Returns:
        Response dict with statusCode and body.
    """
    # Daily EventBridge keep-warm ping (cdk/lib/warmup.ts): return before any
    # I/O so the function is never idle long enough to go Inactive.
    if event.get("warmup"):
        logger.info("Warm-up ping")
        return {"warmup": True}

    records = event.get("Records", [])
    if not records:
        logger.warning("No records in event")
        return _build_response(400, {"error": "No S3 records in event"})

    results: list[dict[str, Any]] = []

    for record in records:
        result = _process_record(record)
        results.append(result)

    # Return overall status based on individual results
    failures = [r for r in results if r.get("statusCode", 200) >= 400]
    if failures and len(failures) == len(results):
        # All records failed
        return _build_response(
            failures[0]["statusCode"],
            {"error": "All records failed", "details": results},
        )

    return _build_response(
        200,
        {"message": f"Processed {len(results)} records", "results": results},
    )


def _process_record(record: dict[str, Any]) -> dict[str, Any]:
    """Process a single S3 event record.

    Args:
        record: A single record from the S3 event.

    Returns:
        Result dict with status and details.
    """
    record_start = time.time()
    file_id: str | None = None  # known once the key parses; used to mark failures

    try:
        # Extract bucket and key from the S3 event record
        s3_info = record.get("s3", {})
        bucket = s3_info.get("bucket", {}).get("name", "")
        raw_key = s3_info.get("object", {}).get("key", "")
        # URL-decode the key (S3 events encode special characters)
        key = urllib.parse.unquote_plus(raw_key)
        file_size = s3_info.get("object", {}).get("size", 0)

        if not bucket or not key:
            logger.error("Missing bucket or key in S3 event record")
            return {"statusCode": 400, "error": "Missing bucket or key in event"}

        logger.append_keys(s3_bucket=bucket, s3_key=key)
        logger.info("Processing S3 object", extra={"file_size": file_size})

        # Parse the S3 key to extract identifiers
        key_parts = _parse_s3_key(key)
        course_id = key_parts["course_id"]
        module_id = key_parts["module_id"]
        file_id = key_parts["file_id"]
        filename = key_parts["filename"]
        extension = _get_file_extension(filename)

        logger.append_keys(
            course_id=course_id,
            module_id=module_id,
            file_id=file_id,
        )

        # Signal the UI that ingestion has started (first server stage after
        # upload; enrichment later flips this to 'enriching' then 'complete').
        # Best-effort: never fails or slows ingestion.
        set_processing_status(file_id, "ingesting")

        # Build FileMetadata
        file_metadata = FileMetadata(
            course_id=course_id,
            module_id=module_id,
            file_id=file_id,
            file_key=key,
            file_size=file_size,
            extension=extension,
        )

        # Download file from S3
        download_start = time.time()
        with _traced_subsegment("S3Download"):
            file_content = _download_file(bucket, key)
        download_latency = time.time() - download_start

        logger.info(
            "S3 download complete",
            extra={
                "download_latency_ms": round(download_latency * 1000, 2),
                "content_size_bytes": len(file_content),
            },
        )

        # Process file through AdapterRegistry → RawElements
        adapter_start = time.time()
        with _traced_subsegment("AdapterExtraction"):
            raw_elements = _registry.process_file(file_content, file_metadata)
        adapter_latency = time.time() - adapter_start
        del file_content  # release the source file (up to 200 MB) before the IR is built

        logger.info(
            "Adapter extraction complete",
            extra={
                "raw_element_count": len(raw_elements),
                "extension": extension,
                "adapter_latency_ms": round(adapter_latency * 1000, 2),
            },
        )

        # Build DocumentIR
        ir_build_start = time.time()
        with _traced_subsegment("IRBuild"):
            document_ir = _ir_builder.build(raw_elements, file_metadata)
        ir_build_latency = time.time() - ir_build_start
        del raw_elements  # the IR holds what's kept; drop the extraction copies

        logger.info(
            "IR build complete",
            extra={
                "element_count": len(document_ir.elements),
                "ir_version": document_ir.ir_version,
                "ir_build_latency_ms": round(ir_build_latency * 1000, 2),
            },
        )

        # Upload extracted images to S3 for later retrieval (image escalation)
        image_upload_start = time.time()
        with _traced_subsegment("ImageUpload"):
            _upload_images_to_s3(document_ir, course_id, module_id)
        image_upload_latency = time.time() - image_upload_start

        # Persist DocumentIR to S3
        persist_start = time.time()
        with _traced_subsegment("IRPersist"):
            s3_path = _ir_persistence.persist(document_ir)
        persist_latency = time.time() - persist_start

        total_latency = time.time() - record_start

        logger.info(
            "Ingestion complete",
            extra={
                "ir_s3_path": s3_path,
                "total_latency_ms": round(total_latency * 1000, 2),
                "download_latency_ms": round(download_latency * 1000, 2),
                "adapter_latency_ms": round(adapter_latency * 1000, 2),
                "ir_build_latency_ms": round(ir_build_latency * 1000, 2),
                "image_upload_latency_ms": round(image_upload_latency * 1000, 2),
                "persist_latency_ms": round(persist_latency * 1000, 2),
            },
        )

        # Send message to enrichment queue to trigger Layer 2 processing.
        # Send the exact ir_version that was persisted so enrichment loads the
        # correct S3 path even if IR_VERSION is bumped in the future.
        if ENRICHMENT_QUEUE_URL:
            _sqs_client.send_message(
                QueueUrl=ENRICHMENT_QUEUE_URL,
                MessageBody=json.dumps({
                    "course_id": course_id,
                    "module_id": module_id,
                    "file_id": file_id,
                    "ir_version": document_ir.ir_version,
                }),
            )
            logger.info("Enrichment queue message sent")
        else:
            logger.warning("ENRICHMENT_QUEUE_URL not configured, skipping enrichment trigger")

        return {
            "statusCode": 200,
            "file_id": file_id,
            "course_id": course_id,
            "module_id": module_id,
            "ir_s3_path": s3_path,
            "element_count": len(document_ir.elements),
        }

    # Each branch returns normally, so Lambda won't retry: the failure is final
    # and the UI is told so. (Crashes such as running out of memory never reach
    # these branches; failure_handler.py marks those files after the retries.)
    except UnsupportedFormatError as exc:
        logger.warning("Unsupported file format", extra={"error": str(exc)})
        _mark_failed(file_id, "This file type isn't supported.")
        return {"statusCode": 400, "error": str(exc)}

    except FileSizeExceededError as exc:
        logger.warning("File size exceeded", extra={"error": str(exc)})
        size_mb = exc.file_size_bytes / (1024 * 1024)
        _mark_failed(
            file_id,
            f"This file is {size_mb:.0f} MB; the limit is {FileSizeExceededError.MAX_SIZE_MB} MB. "
            "Split it into smaller files and upload them separately.",
        )
        return {"statusCode": 400, "error": str(exc)}

    except PageLimitExceededError as exc:
        logger.warning("PDF page limit exceeded", extra={"error": str(exc)})
        _mark_failed(
            file_id,
            f"This PDF has {exc.page_count} pages; the limit is {exc.max_pages}. "
            "Split it into smaller files and upload them separately.",
        )
        return {"statusCode": 400, "error": str(exc)}

    except ExtractionFailureError as exc:
        logger.exception("Extraction failure")
        _mark_failed(
            file_id,
            "The contents of this file couldn't be read. It may be damaged or password-protected.",
        )
        return {"statusCode": 500, "error": str(exc)}

    except ValueError as exc:
        logger.warning("Invalid S3 key format", extra={"error": str(exc)})
        _mark_failed(file_id, "This file couldn't be matched to its module. Try uploading it again.")
        return {"statusCode": 400, "error": str(exc)}

    except Exception as exc:
        logger.exception("Unexpected error during ingestion")
        _mark_failed(file_id, "Something went wrong while reading this file. Try uploading it again.")
        return {"statusCode": 500, "error": f"Internal error: {type(exc).__name__}"}


def _mark_failed(file_id: str | None, reason: str) -> None:
    """Show the file as failed, with why, in the UI (best-effort; no-op without a file_id)."""
    if file_id:
        mark_failed(file_id, reason)


def _download_file(bucket: str, key: str) -> bytes:
    """Download a file from S3.

    Args:
        bucket: S3 bucket name.
        key: S3 object key.

    Returns:
        Raw bytes of the file content.
    """
    response = _s3_client.get_object(Bucket=bucket, Key=key)
    return response["Body"].read()


class _NoopContext:
    """No-op context manager for when X-Ray is not available."""

    def __enter__(self) -> "_NoopContext":
        return self

    def __exit__(self, *args: Any) -> None:
        pass


def _traced_subsegment(name: str) -> Any:
    """Return an X-Ray subsegment context manager, or a no-op if X-Ray is unavailable."""
    if _xray_available and xray_recorder:
        return xray_recorder.in_subsegment(name)
    return _NoopContext()
