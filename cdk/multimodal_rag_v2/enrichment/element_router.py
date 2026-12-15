"""ElementRouter dispatches IRElements to the appropriate enrichment service.

Implements Requirements 3.1, 3.6, 3.7, 3.8, 3.9:
- Routes elements by type (TEXT→TextChunker, IMAGE→VisionService, FORMULA→FormulaService, TABLE→TableService)
- Produces fallback EnrichedElement on enrichment failure
- Retries with exponential backoff on Bedrock throttling (1s, 2s, 4s — max 3 retries)
- Enforces a per-document visual cap (VISION_CAP, 300 by default), spread across
  the document, with vision calls in parallel under a time budget
- Tags every EnrichedElement with current enrichment_version
"""

from __future__ import annotations

import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Protocol

from aws_lambda_powertools import Logger

from ..models.data_models import (
    DocumentIR,
    ElementType,
    EnrichedElement,
    ENRICHMENT_VERSION,
    IRElement,
)

logger = Logger(service="multimodal-rag-enrichment")

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

# Vision coverage per document (CLAUDE_HISTORY.md, 2026-12-15); CDK sets these.
# At most VISUAL_CAP images and raster formulas get a vision description; the
# rest get the fallback. A median call takes ~1.85 s, so the calls run in
# parallel, and none starts after the time budget, which keeps enrichment
# inside its 900 s timeout. The cap was 30 until 2026-12-15.
VISUAL_CAP: int = int(os.environ.get("VISION_CAP", "300"))
VISION_CONCURRENCY: int = max(1, int(os.environ.get("VISION_CONCURRENCY", "12")))
VISION_TIME_BUDGET_SECONDS: float = float(os.environ.get("VISION_TIME_BUDGET_SECONDS", "300"))
BACKOFF_INITIAL_DELAY: float = 1.0
BACKOFF_MULTIPLIER: float = 2.0
MAX_RETRIES: int = 3


# ---------------------------------------------------------------------------
# Service Protocols (dependency injection contracts)
# ---------------------------------------------------------------------------


class TextChunkerProtocol(Protocol):
    """Protocol for the TextChunker service."""

    def enrich(self, element: IRElement) -> list[EnrichedElement]:
        """Enrich a TEXT element into one or more EnrichedElements (semantic chunks)."""
        ...


class VisionServiceProtocol(Protocol):
    """Protocol for the VisionService."""

    def enrich(self, element: IRElement) -> EnrichedElement:
        """Enrich an IMAGE element using vision LLM."""
        ...


class FormulaServiceProtocol(Protocol):
    """Protocol for the FormulaService."""

    def enrich(self, element: IRElement) -> EnrichedElement:
        """Enrich a FORMULA element (text-layer parse or vision fallback)."""
        ...


class TableServiceProtocol(Protocol):
    """Protocol for the TableService."""

    def enrich(self, element: IRElement) -> EnrichedElement:
        """Enrich a TABLE element with structured extraction."""
        ...


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _is_throttling_error(exc: Exception) -> bool:
    """Check if an exception is a Bedrock throttling error (HTTP 429 or ThrottlingException)."""
    exc_type_name = type(exc).__name__

    # botocore ClientError with ThrottlingException code
    if exc_type_name == "ClientError":
        error_code = getattr(exc, "response", {}).get("Error", {}).get("Code", "")
        if error_code in ("ThrottlingException", "TooManyRequestsException"):
            return True
        # Check HTTP status code
        http_status = (
            getattr(exc, "response", {}).get("ResponseMetadata", {}).get("HTTPStatusCode")
        )
        if http_status == 429:
            return True

    # Direct ThrottlingException class name match
    if "Throttling" in exc_type_name or "TooManyRequests" in exc_type_name:
        return True

    return False


def _create_fallback(element: IRElement) -> EnrichedElement:
    """Create a fallback EnrichedElement when enrichment fails.

    Per Requirement 3.6: embedding_text = raw content string (or empty string for binary content).

    For IMAGE elements specifically, preserve `image_s3_key` and synthesize a
    non-empty `embedding_text` (from alt text, else a page/source label) so the
    image is NOT discarded by the retrieval-unit builder. This keeps images that
    failed vision enrichment — or exceeded the per-document visual cap — both
    retrievable and available for query-time image escalation, instead of being
    orphaned in S3.
    """
    if isinstance(element.content, str):
        embedding_text = element.content
    else:
        embedding_text = ""

    image_s3_key = None
    image_description = None
    if element.element_type == ElementType.IMAGE:
        image_s3_key = element.metadata.get("image_s3_key")
        alt = (element.metadata.get("alt") or "").strip()
        if alt:
            embedding_text = alt
            image_description = alt
        else:
            source = element.metadata.get("source") or element.metadata.get("source_format") or ""
            parts = ["Image"]
            if element.provenance.page_num is not None:
                parts.append(f"from page {element.provenance.page_num}")
            if source:
                parts.append(f"({source})")
            embedding_text = " ".join(parts)

    return EnrichedElement(
        element_id=element.element_id,
        element_type=element.element_type,
        provenance=element.provenance,
        embedding_text=embedding_text,
        image_s3_key=image_s3_key,
        image_description=image_description,
        enrichment_version=ENRICHMENT_VERSION,
        is_fallback=True,  # L6: mark so the caller never caches a degraded result
    )


def _spread(indices: list[int], cap: int) -> list[int]:
    """Up to ``cap`` of ``indices``, spread evenly across the document.

    All of them if they fit. Otherwise every chapter keeps some coverage, where
    taking the first ``cap`` described only the start of a long document.
    """
    if cap <= 0:
        return []
    n = len(indices)
    if n <= cap:
        return list(indices)
    return [indices[(k * n) // cap] for k in range(cap)]


def _is_raster_formula(element: IRElement) -> bool:
    """Check if a FORMULA element is raster-only (content is bytes, requiring vision LLM)."""
    return element.element_type == ElementType.FORMULA and isinstance(element.content, bytes)


# ---------------------------------------------------------------------------
# ElementRouter
# ---------------------------------------------------------------------------


class ElementRouter:
    """Routes elements to correct enrichment service by element_type.

    Routing:
    - TEXT → TextChunker (no LLM, no topics/labels/keywords)
    - IMAGE → VisionService (Claude 3 Haiku vision)
    - FORMULA → FormulaService (text-layer parse or vision fallback)
    - TABLE → TableService (structured extraction)

    Handles fallback on failure and enforces the visual cap (VISUAL_CAP calls
    per document, run VISION_CONCURRENCY at a time within
    VISION_TIME_BUDGET_SECONDS). Services are injected via constructor for
    testability; the vision and formula services must be thread-safe.
    """

    def __init__(
        self,
        text_chunker: TextChunkerProtocol,
        vision_service: VisionServiceProtocol,
        formula_service: FormulaServiceProtocol,
        table_service: TableServiceProtocol,
        visual_cap: int | None = None,
        vision_concurrency: int | None = None,
        vision_time_budget_s: float | None = None,
    ) -> None:
        self._text_chunker = text_chunker
        self._vision_service = vision_service
        self._formula_service = formula_service
        self._table_service = table_service
        self._visual_cap = VISUAL_CAP if visual_cap is None else visual_cap
        self._vision_concurrency = max(
            1, VISION_CONCURRENCY if vision_concurrency is None else vision_concurrency
        )
        self._vision_time_budget_s = (
            VISION_TIME_BUDGET_SECONDS if vision_time_budget_s is None else vision_time_budget_s
        )

    def enrich_document(self, document_ir: DocumentIR) -> list[EnrichedElement]:
        """Enrich all elements in a DocumentIR.

        Routes each IRElement to the correct service by element_type. Enforces:
        - Visual cap: at most ``visual_cap`` vision LLM calls per document,
          chosen evenly across the document (Req 3.8)
        - Vision calls in parallel, none started after the time budget
        - Exponential backoff on Bedrock throttling (Req 3.7)
        - Fallback enrichment on any failure (Req 3.6)
        - enrichment_version tagging on every output (Req 3.9)

        Args:
            document_ir: The intermediate representation to enrich.

        Returns:
            List of EnrichedElement instances for all elements, in document
            order. Failed, capped and over-budget elements receive fallback
            enrichment.
        """
        doc_start = time.time()
        elements = document_ir.elements
        results: list[list[EnrichedElement]] = [[] for _ in elements]
        lock = threading.Lock()
        stats = {"fallback_count": 0, "vision_calls": 0, "vision_over_budget": 0}
        type_timings: dict[str, float] = {}
        type_counts: dict[str, int] = {}

        logger.info(
            "Starting document enrichment",
            extra={
                "file_id": document_ir.file_metadata.file_id,
                "total_elements": len(elements),
                "element_types": {
                    etype.value: count
                    for etype, count in document_ir.element_count.items()
                } if hasattr(document_ir, "element_count") else {},
            },
        )

        def record(element: IRElement, latency: float) -> None:
            etype = element.element_type.value
            with lock:
                type_timings[etype] = type_timings.get(etype, 0.0) + latency
                type_counts[etype] = type_counts.get(etype, 0) + 1

        def route(element: IRElement) -> list[EnrichedElement]:
            try:
                return self._enrich_with_backoff(element)
            except Exception:
                # Any unhandled error in the routing logic itself → fallback
                logger.exception(
                    "Unexpected error routing element",
                    extra={
                        "element_id": element.element_id,
                        "element_type": element.element_type.value,
                    },
                )
                with lock:
                    stats["fallback_count"] += 1
                return [_create_fallback(element)]

        # 1. Vision: the chosen elements, in parallel, within the time budget.
        visual = [i for i, el in enumerate(elements) if self._uses_vision(el)]
        chosen = _spread(visual, self._visual_cap)
        deadline = time.monotonic() + self._vision_time_budget_s

        def run_vision(i: int) -> tuple[int, list[EnrichedElement]]:
            element = elements[i]
            start = time.time()
            if time.monotonic() >= deadline:
                with lock:
                    stats["vision_over_budget"] += 1
                out = [_create_fallback(element)]
            else:
                with lock:
                    stats["vision_calls"] += 1
                out = route(element)
            record(element, time.time() - start)
            return i, out

        vision_start = time.time()
        if chosen:
            workers = min(self._vision_concurrency, len(chosen))
            with ThreadPoolExecutor(max_workers=workers) as pool:
                for i, out in pool.map(run_vision, chosen):
                    results[i] = out
        vision_wall = time.time() - vision_start

        # 2. Everything else, in document order. Visual elements over the cap
        #    get the fallback (image fallbacks stay retrievable).
        chosen_set = set(chosen)
        capped = 0
        for i, element in enumerate(elements):
            if i in chosen_set:
                continue
            start = time.time()
            if self._uses_vision(element):
                capped += 1
                results[i] = [_create_fallback(element)]
            else:
                results[i] = route(element)
            record(element, time.time() - start)

        if capped or stats["vision_over_budget"]:
            logger.info(
                "Vision limits applied, using fallback",
                extra={
                    "visual_elements": len(visual),
                    "visual_cap": self._visual_cap,
                    "over_cap": capped,
                    "over_time_budget": stats["vision_over_budget"],
                    "vision_time_budget_s": self._vision_time_budget_s,
                },
            )

        enriched_elements = [r for out in results for r in out]
        for enriched in enriched_elements:
            enriched.enrichment_version = ENRICHMENT_VERSION

        doc_latency = time.time() - doc_start

        logger.info(
            "Document enrichment complete",
            extra={
                "file_id": document_ir.file_metadata.file_id,
                "total_elements": len(elements),
                "enriched_count": len(enriched_elements),
                "vision_calls": stats["vision_calls"],
                "fallback_count": stats["fallback_count"],
                "vision_wall_ms": round(vision_wall * 1000, 2),
                "doc_enrichment_latency_ms": round(doc_latency * 1000, 2),
                "per_type_latency_ms": {k: round(v * 1000, 2) for k, v in type_timings.items()},
                "per_type_counts": type_counts,
            },
        )
        return enriched_elements

    def _enrich_with_backoff(self, element: IRElement) -> list[EnrichedElement]:
        """Attempt enrichment with exponential backoff on Bedrock throttling.

        Retry delays: 1s, 2s, 4s (initial=1s, multiplier=2x, max 3 retries).
        After max retries, produces fallback element.

        Args:
            element: The IRElement to enrich.

        Returns:
            List of EnrichedElement(s) from the service, or fallback on failure.
        """
        delay = BACKOFF_INITIAL_DELAY

        for attempt in range(MAX_RETRIES + 1):
            try:
                return self._dispatch(element)
            except Exception as exc:
                if _is_throttling_error(exc) and attempt < MAX_RETRIES:
                    logger.info(
                        "Bedrock throttling, retrying with backoff",
                        extra={
                            "element_id": element.element_id,
                            "attempt": attempt + 1,
                            "delay_seconds": delay,
                        },
                    )
                    time.sleep(delay)
                    delay *= BACKOFF_MULTIPLIER
                else:
                    # Non-throttling error or max retries exhausted → fallback
                    logger.exception(
                        "Enrichment failed, using fallback",
                        extra={
                            "element_id": element.element_id,
                            "element_type": element.element_type.value,
                            "attempt": attempt + 1,
                            "is_throttling": _is_throttling_error(exc),
                        },
                    )
                    return [_create_fallback(element)]

        # Should not reach here, but safety fallback
        return [_create_fallback(element)]  # pragma: no cover

    def _dispatch(self, element: IRElement) -> list[EnrichedElement]:
        """Dispatch element to the correct service based on element_type.

        Args:
            element: The IRElement to enrich.

        Returns:
            List of EnrichedElement(s) from the appropriate service.

        Raises:
            Any exception from the underlying service (handled by caller).
        """
        match element.element_type:
            case ElementType.TEXT:
                return self._text_chunker.enrich(element)
            case ElementType.IMAGE:
                result = self._vision_service.enrich(element)
                return [result]
            case ElementType.FORMULA:
                result = self._formula_service.enrich(element)
                return [result]
            case ElementType.TABLE:
                result = self._table_service.enrich(element)
                return [result]
            case _:
                logger.warning(
                    "Unknown element type, using fallback",
                    extra={
                        "element_id": element.element_id,
                        "element_type": str(element.element_type),
                    },
                )
                return [_create_fallback(element)]

    def _uses_vision(self, element: IRElement) -> bool:
        """Check if an element type uses the vision LLM (counts toward visual cap).

        IMAGE elements and raster FORMULA elements use vision LLM.
        """
        if element.element_type == ElementType.IMAGE:
            return True
        if _is_raster_formula(element):
            return True
        return False
