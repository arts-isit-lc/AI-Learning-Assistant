"""Topic extraction reads the whole document within its budget (CLAUDE_HISTORY.md, 2026-12-15).

It used to read only the first 15,000 characters, which for a long document
is its first 5-8 pages.
"""

from __future__ import annotations

from types import SimpleNamespace

from ..models.data_models import Provenance
from . import handler as handler_module
from .handler import _TOPIC_EXCERPT_SEPARATOR, _TOPIC_TEXT_BUDGET, _topic_sample_text


def _elem(text: str, page: int, pos: int = 0, fallback: bool = False):
    return SimpleNamespace(
        embedding_text=text,
        provenance=Provenance(page_num=page, position_index=pos),
        is_fallback=fallback,
    )


def test_short_document_is_used_whole_in_document_order():
    # Cached elements arrive first; the sampler restores page order.
    elements = [_elem("Figure: a binary tree", 3), _elem("Chapter 1: Sorting", 1), _elem("Chapter 2: Trees", 2)]

    text, total = _topic_sample_text(elements)
    assert text == "Chapter 1: Sorting\n\nChapter 2: Trees\n\nFigure: a binary tree"
    assert total == len(text)


def test_fallback_descriptions_are_skipped():
    elements = [_elem("Chapter 1: Sorting", 1), _elem("Image from page 2 (pdf_image)", 2, fallback=True)]

    assert _topic_sample_text(elements)[0] == "Chapter 1: Sorting"


def test_long_document_keeps_its_opening_and_reaches_its_end():
    elements = [_elem("Contents: Sorting, Trees, Graphs, Networking, Security. ", 1)]
    elements += [_elem(f"Page {p} discusses topic number {p} in depth. " * 20, p) for p in range(2, 1001)]

    text, total = _topic_sample_text(elements)

    assert len(text) <= _TOPIC_TEXT_BUDGET
    assert total > 900_000  # the whole document's length, for the coverage field
    assert text.startswith("Contents: Sorting, Trees")
    assert text.count(_TOPIC_EXCERPT_SEPARATOR) == 10
    # The last excerpt comes from the end of the document, not its first pages.
    last_page = int(text.rsplit("Page ", 1)[1].split()[0])
    assert last_page > 900


def test_no_text_gives_empty_string():
    assert _topic_sample_text([]) == ("", 0)
    assert _topic_sample_text([_elem("   ", 1), _elem("Image from page 1", 1, fallback=True)]) == ("", 0)


def test_extraction_prompt_mentions_excerpts():
    # The model is told the [...] separators mean excerpts, not missing text.
    import inspect

    assert "excerpts from throughout" in inspect.getsource(handler_module._extract_and_store_topics)
