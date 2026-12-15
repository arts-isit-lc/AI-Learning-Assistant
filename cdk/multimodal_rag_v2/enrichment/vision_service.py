"""VisionService: Structured image analysis via Claude 3 Haiku on Bedrock.

Produces image_type, image_description, topics, labels, and keywords
for IMAGE elements using the Claude 3 Haiku vision model.
"""

from __future__ import annotations

import base64
import json
import threading
import time
from typing import Any

import boto3
from aws_lambda_powertools import Logger

from ..models.data_models import (
    ENRICHMENT_VERSION,
    ElementType,
    EnrichedElement,
    IRElement,
)

logger = Logger(service="multimodal-rag-enrichment")

# Claude Haiku 4.5 via Geo-US cross-Region inference (ca-central-1 has no
# in-Region 4.5 access). Zero-data-retention account => nothing persisted.
MODEL_ID = "us.anthropic.claude-haiku-4-5-20251001-v1:0"

# Bedrock Claude vision accepts jpeg, png, gif, and webp. Adapters do not
# normalize image formats (except the PDF adapter, which emits PNG), so the
# media type must be detected from the actual bytes — a static default would
# mislabel JPEG/GIF/WebP images and Bedrock would reject them.
def _detect_media_type(image_bytes: bytes) -> str | None:
    """Detect a Bedrock-supported image media type from leading magic bytes.

    Returns "image/png", "image/jpeg", "image/gif", or "image/webp" when the
    header is recognized, otherwise None (caller falls back to a metadata hint
    or PNG).
    """
    if not image_bytes or len(image_bytes) < 12:
        return None
    header = image_bytes[:12]
    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if header.startswith(b"GIF87a") or header.startswith(b"GIF89a"):
        return "image/gif"
    if header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        return "image/webp"
    return None

VISION_PROMPT = """\
Analyze this image and return a JSON object with exactly these fields:
- "image_type": a short label (e.g., "diagram", "chart", "photograph", "screenshot", "graph", "table", "illustration")
- "image_description": a 1-3 sentence description of what the image shows
- "topics": an array of 1-10 relevant topics
- "labels": an array of 1-5 short labels for the image
- "keywords": an array of 1-10 searchable keywords

Return ONLY valid JSON, no other text."""


class VisionService:
    """Invokes Claude 3 Haiku vision for structured image analysis.

    Accepts a bedrock_client (boto3 Bedrock Runtime client) via constructor
    for dependency injection and testability.
    """

    def __init__(self, bedrock_client: Any, s3_client: Any | None = None) -> None:
        """Initialize VisionService.

        Args:
            bedrock_client: A boto3 Bedrock Runtime client instance.
            s3_client: boto3 S3 client for images the IR stores by reference.
                Created on first use when not given.
        """
        self._client = bedrock_client
        self._s3_client = s3_client
        self._s3_lock = threading.Lock()

    def _image_bytes(self, element: IRElement) -> bytes:
        """The image to describe.

        The IR stores an uploaded image by its ``image_s3_key`` with empty
        content (CLAUDE_HISTORY.md, 2026-12-15), so it's downloaded here: only
        images that get a vision call are ever fetched.
        """
        if isinstance(element.content, bytes) and element.content:
            return element.content
        if isinstance(element.content, str) and element.content:
            return element.content.encode("utf-8")
        image_s3_key = element.metadata.get("image_s3_key") or ""
        bucket, _, key = image_s3_key.removeprefix("s3://").partition("/")
        if not bucket or not key:
            raise ValueError(
                f"Image element {element.element_id} has no content and no image_s3_key"
            )
        return self._s3().get_object(Bucket=bucket, Key=key)["Body"].read()

    def _s3(self) -> Any:
        # Vision calls run in parallel and boto3.client() isn't thread-safe:
        # create the client once, under a lock.
        with self._s3_lock:
            if self._s3_client is None:
                self._s3_client = boto3.client("s3")
            return self._s3_client

    def enrich(self, element: IRElement) -> EnrichedElement:
        """Analyze an IMAGE element using Claude 3 Haiku vision.

        Args:
            element: An IRElement with element_type=IMAGE and bytes content.

        Returns:
            EnrichedElement with image_type, image_description, topics,
            labels, keywords, and embedding_text.

        Raises:
            Exception: On Bedrock invocation failure or response parsing error.
                ElementRouter handles fallback logic.
        """
        enrich_start = time.time()

        image_bytes = self._image_bytes(element)
        image_base64 = base64.b64encode(image_bytes).decode("utf-8")

        # Determine the media type from the actual image bytes. Falls back to an
        # explicit metadata hint, then PNG. (Detecting from bytes is required
        # because adapters keep the original format — only PDF emits PNG.)
        media_type = _detect_media_type(image_bytes) or element.metadata.get("media_type", "image/png")

        request_body = {
            "anthropic_version": "bedrock-2023-05-31",
            "max_tokens": 1024,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": media_type,
                                "data": image_base64,
                            },
                        },
                        {
                            "type": "text",
                            "text": VISION_PROMPT,
                        },
                    ],
                }
            ],
        }

        logger.info(
            "Invoking vision model",
            extra={
                "element_id": element.element_id,
                "model_id": MODEL_ID,
                "image_size_bytes": len(image_bytes),
                "media_type": media_type,
            },
        )

        llm_start = time.time()
        response = self._client.invoke_model(
            modelId=MODEL_ID,
            contentType="application/json",
            accept="application/json",
            body=json.dumps(request_body),
        )
        llm_latency = time.time() - llm_start

        response_body = json.loads(response["body"].read())
        result = self._parse_response(response_body)

        image_type = result.get("image_type", "unknown")
        image_description = result.get("image_description", "")
        topics = result.get("topics", [])[:10]
        labels = result.get("labels", [])[:5]
        keywords = result.get("keywords", [])[:10]

        embedding_text = f"{image_type}: {image_description}"

        enrich_latency = time.time() - enrich_start

        logger.info(
            "Vision enrichment complete",
            extra={
                "element_id": element.element_id,
                "image_type": image_type,
                "description_length": len(image_description),
                "topic_count": len(topics),
                "label_count": len(labels),
                "keyword_count": len(keywords),
                "llm_latency_ms": round(llm_latency * 1000, 2),
                "total_enrich_latency_ms": round(enrich_latency * 1000, 2),
                "input_tokens": response_body.get("usage", {}).get("input_tokens", 0),
                "output_tokens": response_body.get("usage", {}).get("output_tokens", 0),
            },
        )

        return EnrichedElement(
            element_id=element.element_id,
            element_type=ElementType.IMAGE,
            provenance=element.provenance,
            embedding_text=embedding_text,
            topics=topics,
            labels=labels,
            keywords=keywords,
            image_type=image_type,
            image_description=image_description,
            image_s3_key=element.metadata.get("image_s3_key"),
            enrichment_version=ENRICHMENT_VERSION,
        )

    def _parse_response(self, response_body: dict[str, Any]) -> dict[str, Any]:
        """Extract JSON from Claude response content.

        Args:
            response_body: The parsed response from Bedrock.

        Returns:
            Parsed JSON dict with image analysis fields.

        Raises:
            ValueError: If the response cannot be parsed as JSON.
        """
        content_blocks = response_body.get("content", [])
        for block in content_blocks:
            if block.get("type") == "text":
                text = block["text"].strip()
                # Handle potential markdown code fences
                if text.startswith("```"):
                    lines = text.split("\n")
                    # Remove first and last lines (fences)
                    text = "\n".join(lines[1:-1]).strip()
                return json.loads(text)

        raise ValueError("No text content in vision model response")
