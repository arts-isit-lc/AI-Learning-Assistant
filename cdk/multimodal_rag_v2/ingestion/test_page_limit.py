"""PDF page limit: larger PDFs are rejected before extraction (CLAUDE_HISTORY.md, 2026-12-15)."""

from __future__ import annotations

import sys
from unittest.mock import MagicMock

import pytest

from ..models.data_models import FileMetadata
from .exceptions import PageLimitExceededError


@pytest.fixture
def real_fitz(monkeypatch: pytest.MonkeyPatch):
    """The real PyMuPDF, even when another test module installed a mock."""
    if isinstance(sys.modules.get("fitz"), MagicMock):
        monkeypatch.delitem(sys.modules, "fitz")
    fitz = pytest.importorskip("fitz")
    monkeypatch.setitem(sys.modules, "fitz", fitz)
    from .adapters import pdf_adapter

    monkeypatch.setattr(pdf_adapter, "fitz", fitz)
    return fitz


def _pdf(fitz, pages: int) -> bytes:
    doc = fitz.open()
    for i in range(pages):
        doc.new_page().insert_text((50, 60), f"Page {i + 1}", fontsize=11)
    return doc.tobytes()


def _metadata() -> FileMetadata:
    return FileMetadata(
        course_id="c", module_id="m", file_id="f",
        file_key="courses/c/m/f.pdf", file_size=0, extension="pdf",
    )


def test_default_limit_is_1000_pages() -> None:
    from .adapters import pdf_adapter

    assert pdf_adapter.MAX_PDF_PAGES == 1000


def test_pdf_over_the_limit_is_rejected_before_extraction(real_fitz, monkeypatch) -> None:
    from .adapters import pdf_adapter

    monkeypatch.setattr(pdf_adapter, "MAX_PDF_PAGES", 2)
    extract_page = MagicMock()
    monkeypatch.setattr(pdf_adapter.PdfAdapter, "_extract_page", extract_page)

    with pytest.raises(PageLimitExceededError) as raised:
        pdf_adapter.PdfAdapter().extract(_pdf(real_fitz, 3), _metadata())

    assert (raised.value.page_count, raised.value.max_pages) == (3, 2)
    extract_page.assert_not_called()


def test_pdf_at_the_limit_is_extracted(real_fitz, monkeypatch) -> None:
    from .adapters import pdf_adapter

    monkeypatch.setattr(pdf_adapter, "MAX_PDF_PAGES", 2)

    elements = pdf_adapter.PdfAdapter().extract(_pdf(real_fitz, 2), _metadata())

    assert {e.provenance.page_num for e in elements} == {1, 2}


def test_zero_disables_the_limit(real_fitz, monkeypatch) -> None:
    from .adapters import pdf_adapter

    monkeypatch.setattr(pdf_adapter, "MAX_PDF_PAGES", 0)

    elements = pdf_adapter.PdfAdapter().extract(_pdf(real_fitz, 3), _metadata())

    assert len(elements) == 3
