"""Tests for VisionService media-type detection (Issue #1).

Adapters keep the original image format (only PDF emits PNG), so VisionService
must detect the media type from the actual bytes — otherwise non-PNG images are
mislabeled as image/png and Bedrock rejects them.
"""
from __future__ import annotations

import io
import json
from unittest.mock import MagicMock

from ..models.data_models import ElementType, IRElement, Provenance
from .vision_service import VisionService, _detect_media_type

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 16
GIF = b"GIF89a" + b"\x00" * 16
WEBP = b"RIFF" + b"\x00\x00\x00\x00" + b"WEBP" + b"\x00" * 8


class TestDetectMediaType:
    def test_png(self):
        assert _detect_media_type(PNG) == "image/png"

    def test_jpeg(self):
        assert _detect_media_type(JPEG) == "image/jpeg"

    def test_gif(self):
        assert _detect_media_type(GIF) == "image/gif"

    def test_webp(self):
        assert _detect_media_type(WEBP) == "image/webp"

    def test_unknown_returns_none(self):
        assert _detect_media_type(b"not an image at all!!") is None

    def test_too_short_returns_none(self):
        assert _detect_media_type(b"\xff\xd8") is None

    def test_empty_returns_none(self):
        assert _detect_media_type(b"") is None


def _img_element(content: bytes, metadata=None) -> IRElement:
    return IRElement(
        element_id="img-1",
        content=content,
        element_type=ElementType.IMAGE,
        provenance=Provenance(page_num=1, position_index=0),
        content_hash="h",
        metadata=metadata or {},
    )


def _mock_bedrock_client():
    client = MagicMock()
    payload = json.dumps(
        {
            "content": [
                {
                    "type": "text",
                    "text": json.dumps(
                        {
                            "image_type": "chart",
                            "image_description": "a chart",
                            "topics": ["t"],
                            "labels": ["l"],
                            "keywords": ["k"],
                        }
                    ),
                }
            ]
        }
    ).encode()
    client.invoke_model.return_value = {"body": io.BytesIO(payload)}
    return client


def _sent_media_type(client) -> str:
    body = json.loads(client.invoke_model.call_args.kwargs["body"])
    return body["messages"][0]["content"][0]["source"]["media_type"]


class TestEnrichSendsDetectedMediaType:
    def test_jpeg_sent_as_jpeg(self):
        client = _mock_bedrock_client()
        VisionService(client).enrich(_img_element(JPEG))
        assert _sent_media_type(client) == "image/jpeg"

    def test_gif_sent_as_gif(self):
        client = _mock_bedrock_client()
        VisionService(client).enrich(_img_element(GIF))
        assert _sent_media_type(client) == "image/gif"

    def test_png_sent_as_png(self):
        client = _mock_bedrock_client()
        VisionService(client).enrich(_img_element(PNG))
        assert _sent_media_type(client) == "image/png"


# ---------------------------------------------------------------------------
# Images the IR stores by reference (CLAUDE_HISTORY.md, 2026-12-15)
# ---------------------------------------------------------------------------


def _sent_image_bytes(client) -> bytes:
    import base64

    body = json.loads(client.invoke_model.call_args.kwargs["body"])
    return base64.b64decode(body["messages"][0]["content"][0]["source"]["data"])


class TestImagesFetchedFromS3:
    def test_image_with_empty_content_is_fetched_by_its_key(self):
        client = _mock_bedrock_client()
        s3 = MagicMock()
        s3.get_object.return_value = {"Body": io.BytesIO(JPEG)}
        element = _img_element(
            b"", metadata={"image_s3_key": "s3://ir-bucket/images/c/m/img-1.png"}
        )

        VisionService(client, s3_client=s3).enrich(element)

        s3.get_object.assert_called_once_with(Bucket="ir-bucket", Key="images/c/m/img-1.png")
        assert _sent_image_bytes(client) == JPEG
        assert _sent_media_type(client) == "image/jpeg"

    def test_image_with_bytes_is_not_fetched(self):
        client = _mock_bedrock_client()
        s3 = MagicMock()
        element = _img_element(PNG, metadata={"image_s3_key": "s3://ir-bucket/images/x.png"})

        VisionService(client, s3_client=s3).enrich(element)

        s3.get_object.assert_not_called()
        assert _sent_image_bytes(client) == PNG

    def test_image_with_neither_bytes_nor_key_raises(self):
        # The router turns this into the fallback description.
        import pytest

        with pytest.raises(ValueError):
            VisionService(_mock_bedrock_client(), s3_client=MagicMock()).enrich(_img_element(b""))
