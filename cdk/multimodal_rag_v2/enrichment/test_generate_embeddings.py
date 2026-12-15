"""Tests for _generate_embeddings — backoff + success-rate gate (H5).

Embedding failures used to be swallowed per-unit with no backoff; a throttling
burst then let _store_in_pgvector DELETE+commit an almost-empty index and mark
the file "complete". _generate_embeddings now retries with backoff and RAISES
when too few embeddings succeed, so the SQS record is retried and the existing
index is preserved.

The module-level `embedding_generator` singleton and `time.sleep` are patched.
"""

from __future__ import annotations

import threading

import pytest

from ..models.data_models import ElementType, Provenance, RetrievalUnit
from . import handler as handler_module


class _Embedder:
    """Fake embedding generator with controllable failures."""

    def __init__(self, *, always_fail=False, fail_texts=None, fail_first=0) -> None:
        self.always_fail = always_fail
        self.fail_texts = set(fail_texts or [])
        self.fail_first = fail_first
        self.calls = 0

    def generate(self, text, content_hash):
        self.calls += 1
        if self.always_fail:
            raise RuntimeError("throttled")
        if self.calls <= self.fail_first:
            raise RuntimeError("throttled")
        if text in self.fail_texts:
            raise RuntimeError("permanently bad text")
        return [0.1, 0.2, 0.3]


def _unit(text: str) -> RetrievalUnit:
    return RetrievalUnit(
        retrieval_id=f"ret-{text}",
        parent_element_id="el",
        embedding_text=text,
        element_type=ElementType.TEXT,
        provenance=Provenance(page_num=1, position_index=0),
    )


@pytest.fixture(autouse=True)
def _no_sleep(monkeypatch):
    # Backoff must never sleep for real in tests.
    monkeypatch.setattr(handler_module.time, "sleep", lambda *_: None)


@pytest.fixture
def use_embedder(monkeypatch):
    def _use(embedder):
        monkeypatch.setattr(handler_module, "embedding_generator", embedder)
        return embedder
    return _use


def test_all_succeed_attaches_embeddings_no_raise(use_embedder):
    use_embedder(_Embedder())
    units = [_unit("u1"), _unit("u2")]

    handler_module._generate_embeddings(units)

    assert all("embedding" in u.metadata for u in units)
    assert all(u.metadata["embedding_version"] for u in units)


def test_total_failure_raises(use_embedder):
    use_embedder(_Embedder(always_fail=True))
    units = [_unit("u1"), _unit("u2")]

    with pytest.raises(RuntimeError):
        handler_module._generate_embeddings(units)

    # No embeddings attached — protects the store step from a wipe.
    assert all("embedding" not in u.metadata for u in units)


def test_partial_below_threshold_raises(use_embedder):
    # 1/4 succeed => 0.25 < 0.5 default threshold => raise.
    use_embedder(_Embedder(fail_texts={"u2", "u3", "u4"}))
    units = [_unit("u1"), _unit("u2"), _unit("u3"), _unit("u4")]

    with pytest.raises(RuntimeError):
        handler_module._generate_embeddings(units)


def test_partial_above_threshold_does_not_raise(use_embedder):
    # 3/4 succeed => 0.75 >= 0.5 => no raise; the 3 good ones are attached.
    use_embedder(_Embedder(fail_texts={"u4"}))
    units = [_unit("u1"), _unit("u2"), _unit("u3"), _unit("u4")]

    handler_module._generate_embeddings(units)

    attached = [u for u in units if "embedding" in u.metadata]
    assert len(attached) == 3
    assert "embedding" not in units[3].metadata  # u4 failed


def test_transient_failure_retried_then_succeeds(use_embedder):
    # First two calls throttle, third succeeds -> single unit embeds via backoff.
    embedder = use_embedder(_Embedder(fail_first=2))
    units = [_unit("u1")]

    handler_module._generate_embeddings(units)

    assert "embedding" in units[0].metadata
    assert embedder.calls == 3  # 2 failures + 1 success


def test_no_embeddable_units_returns_without_raise(use_embedder):
    embedder = use_embedder(_Embedder(always_fail=True))
    units = [_unit("   "), _unit("")]  # all empty/whitespace embedding_text

    handler_module._generate_embeddings(units)  # must not raise

    assert embedder.calls == 0


def test_threshold_is_configurable(use_embedder, monkeypatch):
    # Lowering the threshold to 0 disables the gate: 0/2 succeed, no raise.
    monkeypatch.setattr(handler_module, "_MIN_EMBED_SUCCESS_RATE", 0.0)
    use_embedder(_Embedder(always_fail=True))
    units = [_unit("u1"), _unit("u2")]

    handler_module._generate_embeddings(units)  # must not raise


# ---------------------------------------------------------------------------
# Parallel embedding (CLAUDE_HISTORY.md, 2026-12-15)
# ---------------------------------------------------------------------------


class _ConcurrencyProbe:
    """Fake embedder that records how many calls are in flight at once.

    Each call holds for `hold_s` (a real wait: time.sleep is patched out), so
    workers that can overlap do. With `barrier_parties`, a call only succeeds
    once that many calls are in flight together, which proves parallelism.
    """

    def __init__(self, *, hold_s=0.05, barrier_parties=None) -> None:
        self.hold_s = hold_s
        self.barrier = (
            threading.Barrier(barrier_parties, timeout=5) if barrier_parties else None
        )
        self._lock = threading.Lock()
        self.in_flight = 0
        self.max_in_flight = 0

    def generate(self, text, content_hash):
        with self._lock:
            self.in_flight += 1
            self.max_in_flight = max(self.max_in_flight, self.in_flight)
        try:
            if self.barrier is not None:
                self.barrier.wait()
            threading.Event().wait(self.hold_s)
            return [float(text[1:])]  # "u7" -> [7.0]: ties the vector to its unit
        finally:
            with self._lock:
                self.in_flight -= 1


def test_embeds_units_in_parallel(use_embedder, monkeypatch):
    # Sequential calls would time out at the barrier and all fail (=> raise).
    monkeypatch.setattr(handler_module, "_EMBED_CONCURRENCY", 4)
    use_embedder(_ConcurrencyProbe(barrier_parties=4))
    units = [_unit(f"u{i}") for i in range(4)]

    handler_module._generate_embeddings(units)

    assert all("embedding" in u.metadata for u in units)


def test_parallel_embeddings_stay_with_their_units(use_embedder, monkeypatch):
    monkeypatch.setattr(handler_module, "_EMBED_CONCURRENCY", 4)
    use_embedder(_ConcurrencyProbe(hold_s=0.001))
    units = [_unit(f"u{i}") for i in range(40)]

    handler_module._generate_embeddings(units)

    for i, unit in enumerate(units):
        assert unit.metadata["embedding"] == [float(i)]
        assert unit.metadata["embedding_version"]


def test_concurrency_is_capped(use_embedder, monkeypatch):
    # The cap protects the account's shared Titan quota (chat retrieval).
    monkeypatch.setattr(handler_module, "_EMBED_CONCURRENCY", 2)
    probe = use_embedder(_ConcurrencyProbe())
    units = [_unit(f"u{i}") for i in range(8)]

    handler_module._generate_embeddings(units)

    assert probe.max_in_flight == 2
