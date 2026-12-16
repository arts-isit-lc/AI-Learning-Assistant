"""Handler-level integration tests for the chatbot V2 Lambda (Phase 5).

The audit's #1 systemic finding: the large unit-test suite mocks individual
units, so the WIRING between units (the seams) went untested — which is where
the recurring bugs lived (double persistence, grounding vs display disagreeing,
response-shape drift, the inert adaptive loop). These tests call the REAL
main.handler() with only the external IO boundaries stubbed (Bedrock, the
retrieval Lambda, DynamoDB, RDS, AppSync), so the real orchestration, state
machine, block selection, grounding, and response assembly all run end to end.

psycopg2 isn't installed locally, so a fake is injected before importing main
(same pattern as test_eval_parallel.py).
"""
from __future__ import annotations

import json
import os
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

sys.modules.setdefault("psycopg2", SimpleNamespace(connect=lambda *a, **k: None))
sys.path.insert(0, os.path.dirname(__file__))

import main  # noqa: E402
from state_machine import create_default_state  # noqa: E402
from evaluation import EvaluationResult  # noqa: E402

# Mirrors _session_state_view in main.py — the shared session_state shape every
# handler exit returns. Includes the module-completion-probe fields (ADR-007)
# the view exposes to the frontend, not just the original five.
_SESSION_STATE_KEYS = {
    "stage", "module_complete", "engagement_score", "concepts_demonstrated", "tutor_active",
    "interactions", "concepts_discussed_count", "module_concepts_count", "required_concepts",
    "missing_requirements",
}
_TOP_LEVEL_KEYS = {"session_name", "llm_output", "blocks", "llm_verdict", "session_state"}


class _Ctx:
    """Minimal Lambda context for the powertools inject decorator."""
    function_name = "chatbot-v2"
    function_version = "$LATEST"
    invoked_function_arn = "arn:aws:lambda:ca-central-1:0:function:chatbot-v2"
    memory_limit_in_mb = 512
    aws_request_id = "test-req-id"

    def get_remaining_time_in_millis(self):
        return 30000


def _event(message_content="What is recursion?"):
    return {
        "queryStringParameters": {
            "course_id": "c1", "session_id": "s1", "module_id": "m1", "session_name": "Chat",
        },
        "requestContext": {"authorizer": {"email": "student@ubc.ca"}},
        "body": json.dumps({"message_content": message_content}),
    }


def _retrieval(**kw):
    base = dict(
        answer="RAG context about recursion.",
        image_results=[], table_results=[], formula_results=[],
        escalation_used=False, image_analyses=[],
    )
    base.update(kw)
    return SimpleNamespace(**base)


@pytest.fixture
def wire(monkeypatch):
    """Stub only the external IO boundaries; real orchestration runs.

    Returns a control object so a test can tweak the loaded state, the retrieval
    result, and the stream output, and inspect the persistence calls.
    """
    ctl = SimpleNamespace(
        state=create_default_state("s1"),
        retrieval=_retrieval(),
        stream=MagicMock(return_value="LLM answer about recursion."),
        persist_turn=MagicMock(),
        persist_state=MagicMock(),
        evaluate=MagicMock(return_value=EvaluationResult(correct=True, partial=False, confidence=0.9)),
    )
    ctl.state.module_concepts = ["Recursion", "Trees"]
    ctl.state.module_name = "Data Structures"
    ctl.state.allowed_file_ids = ["f1"]

    monkeypatch.setattr(main, "_get_guardrail_config", lambda: ("gid", "DRAFT"))
    monkeypatch.setattr(main, "_get_appsync_url", lambda: "")
    monkeypatch.setattr(main, "_load_session_state", lambda sid: ctl.state)
    monkeypatch.setattr(main, "_load_module_concepts", lambda c, m: (["Recursion", "Trees"], "Data Structures", "", ""))
    monkeypatch.setattr(main, "load_chat_history", lambda *a, **k: [])
    monkeypatch.setattr(main, "_get_allowed_file_ids", lambda m: ["f1"])
    monkeypatch.setattr(main, "evaluate_answer", ctl.evaluate)
    monkeypatch.setattr(main, "invoke_retrieval", lambda *a, **k: ctl.retrieval)
    monkeypatch.setattr(main, "_stream_with_guardrail_retry", lambda **k: ctl.stream(**k))
    monkeypatch.setattr(main, "_persist_turn", ctl.persist_turn)
    monkeypatch.setattr(main, "_persist_session_state", ctl.persist_state)
    monkeypatch.setattr(main, "_get_db_connection", lambda: MagicMock())
    # Access is allowed by default; the refusal paths have their own tests.
    ctl.access = MagicMock(return_value=True)
    monkeypatch.setattr(main, "_caller_owns_session", ctl.access)
    monkeypatch.setattr(main, "persist_message_to_rds", MagicMock())
    monkeypatch.setattr(main, "log_engagement", MagicMock())
    monkeypatch.setattr(
        main, "classify_math_intent",
        lambda msg: SimpleNamespace(needs_compute_lambda=lambda: False, is_discourse_reference=False, compute=False),
    )
    return ctl


# ---------------------------------------------------------------------------
# H1: the adaptive-learning loop must bootstrap (interactions per-turn counter)
# ---------------------------------------------------------------------------


def test_eval_skipped_on_first_interaction(wire):
    # interactions == 0 -> eval gate is closed this turn.
    wire.state.interactions = 0
    resp = main.handler(_event(), _Ctx())
    assert resp["statusCode"] == 200
    wire.evaluate.assert_not_called()


def test_eval_runs_once_interactions_bootstrapped(wire):
    # interactions > 0 -> eval runs. This is the seam H1 broke: interactions used
    # to only increment inside update_state (which only ran if eval ran).
    wire.state.interactions = 1
    main.handler(_event(), _Ctx())
    wire.evaluate.assert_called_once()


def test_interactions_increments_and_is_persisted_each_turn(wire):
    wire.state.interactions = 3
    main.handler(_event(), _Ctx())
    saved = wire.persist_state.call_args.args[0]
    assert saved.interactions == 4  # incremented once for this processed turn


def test_selected_mode_is_persisted(wire):
    # last_mode is persisted so the course-progress debug view can surface the
    # (otherwise transient) Socratic response mode. A correct answer on a
    # bootstrapped turn with no stage advance selects "assess".
    wire.state.interactions = 1
    main.handler(_event(), _Ctx())
    saved = wire.persist_state.call_args.args[0]
    assert saved.last_mode == "assess"


# ---------------------------------------------------------------------------
# Response-shape parity across exits (M6)
# ---------------------------------------------------------------------------


def test_normal_response_shape(wire):
    resp = main.handler(_event(), _Ctx())
    body = json.loads(resp["body"])
    assert _TOP_LEVEL_KEYS <= set(body)
    assert set(body["session_state"]) == _SESSION_STATE_KEYS
    assert body["llm_output"] == "LLM answer about recursion."
    assert body["blocks"][0] == {"type": "text", "content": "LLM answer about recursion."}


def test_guardrail_block_shape_matches_normal(wire):
    # A blocked turn must return the SAME schema as a normal turn (M6). This
    # failed before _session_state_view unified the exits: the normal/guardrail
    # paths omitted tutor_active while the tutor paths included it.
    wire.stream.return_value = {"message": "[blocked]", "blocked": True, "type": "intervention"}
    resp = main.handler(_event(), _Ctx())
    body = json.loads(resp["body"])
    assert _TOP_LEVEL_KEYS <= set(body)
    assert set(body["session_state"]) == _SESSION_STATE_KEYS
    assert body["llm_output"] == "[blocked]"
    assert body["blocks"] == [{"type": "text", "content": "[blocked]"}]


# ---------------------------------------------------------------------------
# Retrieval -> grounding -> display seam (H6/M1): a shown figure is grounded
# ---------------------------------------------------------------------------


def test_figure_is_both_grounded_and_displayed(wire):
    wire.retrieval = _retrieval(image_results=[
        {"retrieval_id": "img-1", "score": 0.9, "page_num": 41,
         "description": "Figure 4.1: a bar chart of exam scores"},
    ])
    resp = main.handler(_event(message_content="explain figure 4.1"), _Ctx())
    body = json.loads(resp["body"])

    # Display seam: the figure block is attached to the response.
    assert {"type": "figure", "id": "img-1"} in body["blocks"]

    # Grounding seam: the figure's description reached the generation prompt, so
    # the model won't disclaim a figure it is simultaneously showing.
    system_prompt = wire.stream.call_args.kwargs["system_prompt"]
    assert "Figures shown to the student" in system_prompt
    assert "Figure 4.1: a bar chart of exam scores" in system_prompt


def test_no_figure_reference_attaches_no_figure(wire):
    # An unreferenced figure with a (meaningless) RRF-scale score is NOT shown.
    wire.retrieval = _retrieval(image_results=[
        {"retrieval_id": "img-9", "score": 0.03, "page_num": 5, "description": "unrelated"},
    ])
    resp = main.handler(_event(message_content="what is recursion?"), _Ctx())
    body = json.loads(resp["body"])
    assert all(b.get("type") != "figure" for b in body["blocks"])


def test_greet_turn_attaches_no_visual_blocks_even_when_escalated(wire):
    # First message of a new chat = greet mode (interactions == 0). There is no
    # student query, so retrieval runs on an auto-generated topic-overview query
    # and the retriever may escalate on image hits — which, on any other turn,
    # would attach the top images with no figure reference. The greeting must
    # stay text-only: no PDF pages dumped under the opening message.
    wire.state.interactions = 0
    wire.retrieval = _retrieval(
        escalation_used=True,
        image_results=[
            {"retrieval_id": "img-1", "score": 0.03, "page_num": 3, "description": "a PDF page"},
            {"retrieval_id": "img-2", "score": 0.02, "page_num": 4, "description": "another PDF page"},
        ],
    )
    resp = main.handler(_event(message_content=""), _Ctx())
    body = json.loads(resp["body"])

    # No visual blocks of any kind ride along with the greeting.
    assert all(b.get("type") not in ("figure", "table", "formula") for b in body["blocks"])
    # But retrieval text still grounds the greeting's opening question.
    system_prompt = wire.stream.call_args.kwargs["system_prompt"]
    assert "RAG context about recursion." in system_prompt


def test_non_greet_turn_still_attaches_escalated_figures(wire):
    # Guard against over-suppression: the greet-only gate must not regress normal
    # turns. An escalated figure on a real Q&A turn is still shown.
    wire.state.interactions = 2
    wire.retrieval = _retrieval(
        escalation_used=True,
        image_results=[
            {"retrieval_id": "img-1", "score": 0.03, "page_num": 41, "description": "a chart"},
        ],
    )
    resp = main.handler(_event(message_content="tell me about the chart"), _Ctx())
    body = json.loads(resp["body"])
    assert {"type": "figure", "id": "img-1"} in body["blocks"]


# ---------------------------------------------------------------------------
# Tutor path persists blocks + keeps schema parity (M5/M6)
# ---------------------------------------------------------------------------


def test_tutor_turn_persists_text_blocks_and_matches_schema(wire, monkeypatch):
    wire.state.tutor_state = {"active": True, "completed": False, "step_list": []}
    # Tutor runtime yields a prompt (its internals aren't under test here).
    monkeypatch.setattr(main, "process_tutor_turn", lambda ts, msg: (ts, "tutor system prompt"))

    resp = main.handler(_event(message_content="next step"), _Ctx())
    body = json.loads(resp["body"])

    assert resp["statusCode"] == 200
    # Tutor reply persisted as a single text block via the shared helper (M5),
    # so tutor turns reconstruct on history reload like normal turns.
    wire.persist_turn.assert_called_once()
    persisted_blocks = wire.persist_turn.call_args.args[3]
    assert persisted_blocks == [{"type": "text", "content": "LLM answer about recursion."}]
    assert body["blocks"] == [{"type": "text", "content": "LLM answer about recursion."}]
    # Schema parity + tutor_active reflected.
    assert set(body["session_state"]) == _SESSION_STATE_KEYS
    assert body["session_state"]["tutor_active"] is True


# ---------------------------------------------------------------------------
# Latency instrumentation is wired (diagnostic breakdown log)
# ---------------------------------------------------------------------------


def test_latency_breakdown_is_emitted_with_phase_keys(wire, monkeypatch):
    wire.state.interactions = 1  # so eval runs and eval_ms is present too
    calls = []
    monkeypatch.setattr(main.logger, "info", lambda msg, **kw: calls.append(kw.get("extra", {})))

    main.handler(_event(), _Ctx())

    breakdowns = [e for e in calls if e.get("event") == "latency_breakdown"]
    assert len(breakdowns) == 1
    b = breakdowns[0]
    for key in (
        "total_ms", "time_to_generation_ms", "generation_ms",
        "retrieval_ms", "eval_ms", "persist_ms",
        "state_load_ms", "history_load_ms",
    ):
        assert key in b, f"latency breakdown missing {key}"
        assert isinstance(b[key], (int, float))


# ---------------------------------------------------------------------------
# Ordering-bug fix: time_sent must reflect TURN time on every persist path
# ---------------------------------------------------------------------------


def test_normal_turn_threads_turn_timestamps_to_persist(wire):
    main.handler(_event(), _Ctx())
    kwargs = wire.persist_turn.call_args.kwargs
    # The handler passes the turn's timestamps so RDS ordering reflects when the
    # turn happened, not when the (possibly async/delayed) projection is written.
    assert kwargs.get("user_time_sent") is not None
    assert kwargs.get("ai_time_sent") is not None
    assert kwargs["user_time_sent"] <= kwargs["ai_time_sent"]


def test_guardrail_block_persists_with_turn_timestamps(wire):
    # A blocked turn writes RDS synchronously; it must still carry turn-time
    # timestamps so it can't jump ahead of a still-queued prior turn.
    wire.stream.return_value = {"message": "[blocked]", "blocked": True, "type": "intervention"}
    main.handler(_event(), _Ctx())

    calls = main.persist_message_to_rds.call_args_list
    student_call = [c for c in calls if c.kwargs.get("student_sent") is True][0]
    ai_call = [c for c in calls if c.kwargs.get("student_sent") is False][0]
    assert student_call.kwargs.get("time_sent") is not None
    assert ai_call.kwargs.get("time_sent") is not None
    assert student_call.kwargs.get("time_sent") <= ai_call.kwargs.get("time_sent")


# ---------------------------------------------------------------------------
# Option B: the AppSync stream is authoritative, so EVERY handler exit path that
# streamed text must emit exactly ONE terminal message via _stream_final — the
# final blocks/metadata on a shown turn, or error=True on failure. A missing
# terminal message hangs the client until its 130s watchdog and then shows the
# retry banner even though the answer streamed. These pin that seam.
# ---------------------------------------------------------------------------


def test_normal_turn_emits_one_terminal_stream_message(wire, monkeypatch):
    sf = MagicMock()
    monkeypatch.setattr(main, "_stream_final", sf)
    main.handler(_event(), _Ctx())
    sf.assert_called_once()
    kwargs = sf.call_args.kwargs
    assert kwargs.get("llm_output") == "LLM answer about recursion."
    assert kwargs.get("blocks") == [{"type": "text", "content": "LLM answer about recursion."}]
    assert not kwargs.get("error")  # a shown answer is not an error


def test_guardrail_block_emits_one_terminal_stream_message(wire, monkeypatch):
    # A guardrail redirect is a SHOWN message (no error flag) — delivered over
    # the stream so the client renders it even if the POST already timed out.
    wire.stream.return_value = {"message": "[blocked]", "blocked": True, "type": "intervention"}
    sf = MagicMock()
    monkeypatch.setattr(main, "_stream_final", sf)
    main.handler(_event(), _Ctx())
    sf.assert_called_once()
    kwargs = sf.call_args.kwargs
    assert kwargs.get("llm_output") == "[blocked]"
    assert kwargs.get("blocks") == [{"type": "text", "content": "[blocked]"}]
    assert not kwargs.get("error")


def test_tutor_turn_emits_one_terminal_stream_message(wire, monkeypatch):
    # The tutor path streams text via _stream_with_guardrail_retry, so it must
    # emit the terminal message too (this was the gap: it returned HTTP 200 but
    # never terminated the stream, so a slow tutor turn hung the watchdog).
    wire.state.tutor_state = {"active": True, "completed": False, "step_list": []}
    monkeypatch.setattr(main, "process_tutor_turn", lambda ts, msg: (ts, "tutor system prompt"))
    sf = MagicMock()
    monkeypatch.setattr(main, "_stream_final", sf)
    main.handler(_event(message_content="next step"), _Ctx())
    sf.assert_called_once()
    kwargs = sf.call_args.kwargs
    assert kwargs.get("llm_output") == "LLM answer about recursion."
    assert kwargs.get("blocks") == [{"type": "text", "content": "LLM answer about recursion."}]
    assert not kwargs.get("error")


def test_tutor_guardrail_block_emits_one_terminal_stream_message(wire, monkeypatch):
    wire.state.tutor_state = {"active": True, "completed": False, "step_list": []}
    monkeypatch.setattr(main, "process_tutor_turn", lambda ts, msg: (ts, "tutor system prompt"))
    wire.stream.return_value = {"message": "[blocked]", "blocked": True, "type": "intervention"}
    sf = MagicMock()
    monkeypatch.setattr(main, "_stream_final", sf)
    resp = main.handler(_event(message_content="next step"), _Ctx())
    assert json.loads(resp["body"])["llm_output"] == "[blocked]"
    sf.assert_called_once()
    kwargs = sf.call_args.kwargs
    assert kwargs.get("llm_output") == "[blocked]"
    assert not kwargs.get("error")


# ---------------------------------------------------------------------------
# Completion state must latch regardless of guardrail intervention. The bug: a
# guardrail-blocked "complete" turn returned early WITHOUT persisting session
# state, leaving the impossible state module_complete=true /
# completion_message_sent=false — so the next turn re-selected "complete",
# regenerated, and was blocked again (an infinite completion loop). Business
# state (decided by engagement metrics) must not depend on the completion
# message clearing the content filter.
# ---------------------------------------------------------------------------


def _make_completion_gate_trip(ctl):
    # State where the completion METRICS gate first trips THIS turn: interactions
    # >= 5, engagement >= 0.5, and >= required concepts discussed (module has 2
    # concepts -> ceil(0.5 * 2) = 1 required). module_complete/pending/sent are
    # all still False, so this is the TRIGGER turn — it runs its normal
    # instructional mode and only latches completion_pending afterward.
    ctl.state.interactions = 5
    ctl.state.engagement_score = 1.0
    ctl.state.concepts_discussed = ["Recursion"]
    ctl.state.module_complete = False
    ctl.state.completion_pending = False
    ctl.state.completion_message_sent = False


def _make_completion_ready(ctl):
    # State AT the deferred completion turn: the trigger turn already ran and
    # persisted module_complete=True + completion_pending=True (sent still
    # False), so select_mode picks "complete" on THIS turn. Used by the tests
    # that exercise the completion turn itself (latch, guardrail retry/fallback,
    # dedicated prompt, skip-retrieval).
    _make_completion_gate_trip(ctl)
    ctl.state.module_complete = True
    ctl.state.completion_pending = True


def _assert_completion_invariants(s):
    # I1: completion_message_sent ⇒ module_complete
    # I2: completion_pending ⇒ (module_complete ∧ ¬completion_message_sent)
    # Together: pending and sent are mutually exclusive and both imply completion.
    if s.completion_message_sent:
        assert s.module_complete is True, "I1 violated: sent but not module_complete"
        assert s.completion_pending is False, "I2 violated: sent AND pending"
    if s.completion_pending:
        assert s.module_complete is True, "I2 violated: pending but not module_complete"
        assert s.completion_message_sent is False, "I2 violated: pending AND sent"


def test_blocked_completion_turn_latches_completion_state(wire, monkeypatch):
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: [])
    _make_completion_ready(wire)
    wire.stream.return_value = {"message": "[blocked]", "blocked": True, "type": "output"}

    resp = main.handler(_event(), _Ctx())
    assert resp["statusCode"] == 200

    # State is now persisted on the blocked path (previously it was not persisted
    # at all), and both completion flags latch — the impossible state is gone.
    # (The output block triggers the constrained retry, which is also blocked
    # here since the stub returns the same blocked dict, so it's a fallback.)
    saved = wire.persist_state.call_args.args[0]
    assert saved.module_complete is True
    assert saved.completion_message_sent is True
    assert saved.completion_message_source == "blocked_fallback"


def test_blocked_completion_does_not_reloop_next_turn(wire, monkeypatch):
    # After a blocked completion latches completion_message_sent, the NEXT turn
    # must select post_completion — NOT complete again (the infinite loop).
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: [])
    _make_completion_ready(wire)
    wire.stream.return_value = {"message": "[blocked]", "blocked": True, "type": "output"}
    main.handler(_event(), _Ctx())  # blocked complete turn — latches the flag
    persisted = wire.persist_state.call_args.args[0]
    assert persisted.completion_message_sent is True

    # Next turn loads the persisted state (as production would) — must be
    # post_completion, NOT complete again (the infinite loop).
    monkeypatch.setattr(main, "_load_session_state", lambda sid: persisted)
    wire.stream.return_value = "A normal follow-up answer."  # stream succeeds now
    main.handler(_event(), _Ctx())
    saved = wire.persist_state.call_args.args[0]  # most recent persist
    assert saved.last_mode == "post_completion"


def test_successful_completion_latches_state_and_next_turn_is_post_completion(wire, monkeypatch):
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: ["Graph Algorithms"])
    _make_completion_ready(wire)
    wire.stream.return_value = "Congratulations, you've completed this module!"

    main.handler(_event(), _Ctx())
    saved = wire.persist_state.call_args.args[0]
    assert saved.module_complete is True
    assert saved.completion_message_sent is True
    assert saved.completion_message_source == "generated"
    assert saved.last_mode == "complete"

    # Next turn loads the persisted state (as production would) -> post_completion
    # (no re-congratulation).
    monkeypatch.setattr(main, "_load_session_state", lambda sid: saved)
    main.handler(_event(), _Ctx())
    saved2 = wire.persist_state.call_args.args[0]
    assert saved2.last_mode == "post_completion"


# ---------------------------------------------------------------------------
# The completion turn must ACKNOWLEDGE completion, not ask another course
# question. In prod the complete turn kept teaching because the full teaching
# history + the student's latest on-topic answer out-competed the brief
# "congratulate only" system prompt. Fix: generate the complete turn from a
# CLEAN context (empty history + a neutral trigger) so the dedicated completion
# prompt is the sole driver. These tests pin that seam and its scope.
# ---------------------------------------------------------------------------


def test_completion_turn_generates_from_clean_context(wire, monkeypatch):
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: ["Graph Algorithms"])
    _make_completion_ready(wire)
    # A real teaching history that would normally be threaded into generation.
    monkeypatch.setattr(main, "load_chat_history", lambda *a, **k: [
        {"role": "user", "content": "What is a stack?"},
        {"role": "assistant", "content": "A stack is LIFO. Here's a question for you..."},
    ])
    wire.stream.return_value = "Congratulations, you've completed this module!"

    main.handler(_event(message_content="A queue is FIFO."), _Ctx())

    # The generation call for the complete turn dropped the teaching history and
    # replaced the student's on-topic message with the neutral trigger, so only
    # the completion system prompt steers the model.
    kwargs = wire.stream.call_args.kwargs
    assert kwargs["prompt_history"] == []
    assert kwargs["user_message"] == main.COMPLETION_TRIGGER_MESSAGE


def test_non_completion_turn_keeps_teaching_history(wire, monkeypatch):
    # Scope guard: the clean-context reset is for the completion turn ONLY. A
    # normal assess turn must still receive the teaching history + the student's
    # real message so the tutor stays contextual.
    wire.state.interactions = 3
    history = [
        {"role": "user", "content": "What is a stack?"},
        {"role": "assistant", "content": "A stack is LIFO."},
    ]
    monkeypatch.setattr(main, "load_chat_history", lambda *a, **k: list(history))

    main.handler(_event(message_content="A queue is FIFO."), _Ctx())

    kwargs = wire.stream.call_args.kwargs
    assert kwargs["prompt_history"] == history
    assert kwargs["user_message"] == "A queue is FIFO."


# ---------------------------------------------------------------------------
# Deferred completion (one-turn deferral). The turn that first meets the metrics
# gate keeps its NORMAL instructional mode so the student's in-flight answer
# gets a real reply; the congratulation fires on the NEXT turn from a clean
# context. This is the architectural intent — tested via behavior, not internals.
# ---------------------------------------------------------------------------


def test_completion_is_deferred_one_turn_then_acknowledges(wire, monkeypatch):
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: ["Graph Algorithms"])

    # --- Phase 1: the trigger turn (gate first trips on this message) ----------
    _make_completion_gate_trip(wire)
    history = [
        {"role": "user", "content": "What is a stack?"},
        {"role": "assistant", "content": "A stack is LIFO. Here's a question for you..."},
    ]
    monkeypatch.setattr(main, "load_chat_history", lambda *a, **k: list(history))
    wire.stream.return_value = "Good — and note the amortized cost of a dynamic array."

    main.handler(_event(message_content="A queue is FIFO."), _Ctx())

    trigger_state = wire.persist_state.call_args.args[0]
    # The student's answer got a REAL instructional reply, not a congratulation:
    assert trigger_state.last_mode != "complete"
    # ...generated WITH the teaching context (not the clean completion context).
    trigger_kwargs = wire.stream.call_args.kwargs
    assert trigger_kwargs["prompt_history"] == history
    assert trigger_kwargs["user_message"] == "A queue is FIFO."
    # Completion is now pending (latched AFTER mode selection), not yet sent.
    assert trigger_state.module_complete is True
    assert trigger_state.completion_pending is True
    assert trigger_state.completion_message_sent is False
    _assert_completion_invariants(trigger_state)

    # --- Phase 2: the next turn delivers the congratulation --------------------
    monkeypatch.setattr(main, "_load_session_state", lambda sid: trigger_state)
    wire.stream.return_value = "Congratulations, you've completed this module!"

    main.handler(_event(message_content="Thanks!"), _Ctx())

    done_state = wire.persist_state.call_args.args[0]
    assert done_state.last_mode == "complete"
    # ...and this turn WAS generated from the clean completion context.
    done_kwargs = wire.stream.call_args.kwargs
    assert done_kwargs["prompt_history"] == []
    assert done_kwargs["user_message"] == main.COMPLETION_TRIGGER_MESSAGE
    assert done_state.completion_message_sent is True
    assert done_state.completion_pending is False
    _assert_completion_invariants(done_state)


def test_completion_invariants_hold_across_full_lifecycle(wire, monkeypatch):
    # Drive trigger -> deferred(complete) -> post_completion and assert I1/I2
    # after EVERY persisted state, not just the individual behaviors.
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: [])
    _make_completion_gate_trip(wire)
    wire.stream.return_value = "A normal instructional reply."

    main.handler(_event(), _Ctx())
    s1 = wire.persist_state.call_args.args[0]
    _assert_completion_invariants(s1)
    assert s1.completion_pending is True and s1.last_mode != "complete"

    monkeypatch.setattr(main, "_load_session_state", lambda sid: s1)
    wire.stream.return_value = "Congratulations, you've completed this module!"
    main.handler(_event(), _Ctx())
    s2 = wire.persist_state.call_args.args[0]
    _assert_completion_invariants(s2)
    assert s2.last_mode == "complete"

    monkeypatch.setattr(main, "_load_session_state", lambda sid: s2)
    wire.stream.return_value = "Sure — happy to keep going."
    main.handler(_event(), _Ctx())
    s3 = wire.persist_state.call_args.args[0]
    _assert_completion_invariants(s3)
    assert s3.last_mode == "post_completion"


def test_input_block_on_deferred_turn_keeps_pending_and_holds_invariants(wire, monkeypatch):
    # An INPUT block on the deferred completion turn must NOT burn the one-shot:
    # the student never saw a congratulation, so completion_pending stays True
    # (re-attempt next clean turn) and I2 still holds.
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: [])
    _make_completion_ready(wire)  # at the deferred turn (pending=True)
    wire.stream.return_value = {"message": "[blocked]", "blocked": True, "type": "input"}

    main.handler(_event(), _Ctx())

    saved = wire.persist_state.call_args.args[0]
    assert saved.completion_message_sent is False
    assert saved.completion_pending is True
    _assert_completion_invariants(saved)


# ---------------------------------------------------------------------------
# Option C: a completion message blocked by the OUTPUT guardrail is retried ONCE
# with a constrained prompt (no recommendations / other modules, < 40 words)
# with a constrained prompt (no recommendations / other modules, < 40 words)
# instead of degrading to the generic "let me rephrase" redirect. The retry is
# scoped to mode=="complete" + output block only.
# ---------------------------------------------------------------------------


def test_blocked_completion_retries_with_constrained_prompt_and_persists(wire, monkeypatch):
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: ["Graph Algorithms"])
    _make_completion_ready(wire)
    # Normal completion is output-blocked; the constrained retry succeeds.
    wire.stream.side_effect = [
        {"message": "[blocked]", "blocked": True, "type": "output"},
        "Congratulations, you've completed this module.",
    ]

    resp = main.handler(_event(), _Ctx())
    body = json.loads(resp["body"])

    # The retry output is shown/persisted — NOT the guardrail redirect.
    assert body["llm_output"] == "Congratulations, you've completed this module."
    # Normal persistence path ran (message written to history) and state latched.
    wire.persist_turn.assert_called_once()
    saved = wire.persist_state.call_args.args[0]
    assert saved.module_complete is True
    assert saved.completion_message_sent is True
    assert saved.completion_message_source == "guardrail_retry"
    # The retry used the constrained prompt (the second stream call).
    assert wire.stream.call_count == 2
    retry_prompt = wire.stream.call_args_list[-1].kwargs["system_prompt"]
    assert "under 40 words" in retry_prompt
    assert "other modules" in retry_prompt


def test_blocked_completion_retry_also_blocked_falls_back_and_latches(wire, monkeypatch):
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: [])
    _make_completion_ready(wire)
    wire.stream.side_effect = [
        {"message": "[blocked]", "blocked": True, "type": "output"},
        {"message": "[blocked again]", "blocked": True, "type": "output"},
    ]

    resp = main.handler(_event(), _Ctx())
    body = json.loads(resp["body"])

    # Retry also blocked -> keep the original redirect, but state STILL latches
    # (correctness fix), so there is no infinite completion loop.
    assert body["llm_output"] == "[blocked]"
    assert wire.stream.call_count == 2
    saved = wire.persist_state.call_args.args[0]
    assert saved.module_complete is True
    assert saved.completion_message_sent is True
    assert saved.completion_message_source == "blocked_fallback"


def test_non_completion_output_block_does_not_retry(wire):
    # A blocked ASSESS turn (not complete) must NOT trigger the completion retry.
    wire.state.interactions = 1  # bootstrapped; correct answer -> assess, not complete
    wire.stream.return_value = {"message": "[blocked]", "blocked": True, "type": "output"}
    main.handler(_event(), _Ctx())
    assert wire.stream.call_count == 1  # no retry


def test_completion_input_block_does_not_retry_and_does_not_burn_completion(wire, monkeypatch):
    # An INPUT block on a completion turn is not retried (regenerating the output
    # can't fix a blocked input). The student never saw a congratulation, so the
    # one-shot completion is NOT burned — completion_message_sent stays False so
    # the next clean turn re-attempts it — while the module_complete verdict
    # (a metrics decision) still latches and state is persisted.
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: [])
    _make_completion_ready(wire)
    wire.stream.return_value = {"message": "[blocked]", "blocked": True, "type": "input"}
    main.handler(_event(), _Ctx())
    assert wire.stream.call_count == 1  # no retry
    wire.persist_state.assert_called_once()  # state still persisted
    saved = wire.persist_state.call_args.args[0]
    assert saved.module_complete is True
    assert saved.completion_message_sent is False
    assert saved.completion_message_source == ""


# ---------------------------------------------------------------------------
# The completion turn uses a DEDICATED prompt (no Socratic identity, no RAG) so
# the model actually acknowledges completion instead of being out-competed into
# another teaching question, and it skips retrieval entirely.
# ---------------------------------------------------------------------------


def test_completion_turn_uses_dedicated_prompt_without_rag(wire, monkeypatch):
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: ["Graph Algorithms"])
    _make_completion_ready(wire)  # concepts_discussed=["Recursion"], module_concepts=["Recursion","Trees"]
    wire.retrieval = _retrieval(answer="RAG context about recursion.")
    wire.stream.return_value = "Congratulations, you've completed the module!"

    main.handler(_event(), _Ctx())

    prompt = wire.stream.call_args.kwargs["system_prompt"]
    # It's the completion acknowledgement prompt...
    assert "COMPLETED the module" in prompt
    assert "Do NOT ask" in prompt
    # ...it suggests the not-yet-covered module topic ("Trees")...
    assert "Trees" in prompt
    # ...and it does NOT carry RAG context or the Socratic base identity (which
    # is what made the model keep teaching).
    assert "RAG context about recursion." not in prompt
    assert "guided questioning" not in prompt


def test_completion_turn_skips_retrieval(wire, monkeypatch):
    monkeypatch.setattr(main, "_load_other_module_names", lambda c, m: [])
    _make_completion_ready(wire)
    retrieval_spy = MagicMock(return_value=wire.retrieval)
    monkeypatch.setattr(main, "invoke_retrieval", retrieval_spy)
    wire.stream.return_value = "Congratulations, you've completed the module!"

    main.handler(_event(), _Ctx())

    # No retrieval Lambda call on the completion turn (sequential path).
    retrieval_spy.assert_not_called()


def test_state_load_failure_emits_error_terminal_message(wire, monkeypatch):
    # A failed exit must terminate the stream with error=True so the client
    # surfaces the retry banner immediately instead of waiting out the watchdog.
    import botocore.exceptions

    def _boom(sid):
        raise botocore.exceptions.ClientError(
            {"Error": {"Code": "InternalServerError", "Message": "boom"}}, "GetItem"
        )

    monkeypatch.setattr(main, "_load_session_state", _boom)
    sf = MagicMock()
    monkeypatch.setattr(main, "_stream_final", sf)
    resp = main.handler(_event(), _Ctx())
    assert resp["statusCode"] == 503
    sf.assert_called_once()
    assert sf.call_args.kwargs.get("error") is True


# ---------------------------------------------------------------------------
# Warm-up ping (cdk/lib/warmup.ts): the daily keep-warm invoke returns before
# any IO so it never touches Bedrock, retrieval, DynamoDB, RDS or AppSync.
# ---------------------------------------------------------------------------


def test_warmup_ping_returns_before_any_io(monkeypatch):
    def _fail(*a, **k):
        raise AssertionError("warm-up ping must not reach request handling")

    for name in ("_get_guardrail_config", "_get_appsync_url", "_load_session_state",
                 "invoke_retrieval", "_get_db_connection"):
        monkeypatch.setattr(main, name, _fail)

    assert main.handler({"warmup": True}, _Ctx()) == {"warmup": True}


# ---------------------------------------------------------------------------
# Authorization: the caller must be enrolled and own the session
# ---------------------------------------------------------------------------


class _PgError(Exception):
    pass


class _PgOperationalError(_PgError):
    pass


class _PgInterfaceError(_PgError):
    pass


def _real_pg_errors(monkeypatch):
    # The psycopg2 stand-in used by these tests has no exception classes.
    monkeypatch.setattr(main, "psycopg2", SimpleNamespace(
        Error=_PgError, OperationalError=_PgOperationalError, InterfaceError=_PgInterfaceError,
    ))


def test_access_check_uses_the_authorizer_email_and_request_ids(wire):
    resp = main.handler(_event(), _Ctx())
    assert resp["statusCode"] == 200
    wire.access.assert_called_once_with("student@ubc.ca", "c1", "m1", "s1")


def test_refused_caller_gets_403_and_nothing_runs(wire, monkeypatch):
    wire.access.return_value = False
    stream_final = MagicMock()
    monkeypatch.setattr(main, "_stream_final", stream_final)
    load_state = MagicMock()
    monkeypatch.setattr(main, "_load_session_state", load_state)

    resp = main.handler(_event(), _Ctx())

    assert resp["statusCode"] == 403
    load_state.assert_not_called()       # no session state read
    wire.stream.assert_not_called()      # no model call
    wire.persist_turn.assert_not_called()  # nothing written into the session
    wire.persist_state.assert_not_called()
    stream_final.assert_not_called()     # nothing pushed to the session's stream


def test_query_string_email_is_ignored(wire):
    event = _event()
    event["requestContext"] = {}
    event["queryStringParameters"]["email"] = "student@ubc.ca"

    resp = main.handler(event, _Ctx())

    assert resp["statusCode"] == 401
    wire.access.assert_not_called()
    wire.stream.assert_not_called()


def test_database_failure_during_access_check_fails_closed(wire, monkeypatch):
    _real_pg_errors(monkeypatch)
    wire.access.side_effect = _PgOperationalError("proxy unavailable")
    stream_final = MagicMock()
    monkeypatch.setattr(main, "_stream_final", stream_final)

    resp = main.handler(_event(), _Ctx())

    assert resp["statusCode"] == 503
    wire.stream.assert_not_called()
    stream_final.assert_called_once_with("s1", error=True)


def test_access_check_time_is_in_the_latency_breakdown(wire, monkeypatch):
    info = MagicMock(wraps=main.logger.info)
    monkeypatch.setattr(main.logger, "info", info)

    main.handler(_event(), _Ctx())

    breakdowns = [c.kwargs["extra"] for c in info.call_args_list
                  if c.kwargs.get("extra", {}).get("event") == "latency_breakdown"]
    assert breakdowns and "access_check_ms" in breakdowns[0]


# ---------------------------------------------------------------------------
# _caller_owns_session: the query and its connection handling
# ---------------------------------------------------------------------------

_SID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
_MID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
_CID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"


class _Cursor:
    def __init__(self, conn):
        self._conn = conn

    def execute(self, sql, params):
        self._conn.executed.append((sql, params))
        if self._conn.fail_with:
            raise self._conn.fail_with

    def fetchone(self):
        return self._conn.row

    def close(self):
        pass


class _Conn:
    def __init__(self, row=(1,), fail_with=None):
        self.row = row
        self.fail_with = fail_with
        self.executed = []
        self.rolled_back = False
        self.closed = 0

    def cursor(self):
        return _Cursor(self)

    def rollback(self):
        self.rolled_back = True

    def close(self):
        self.closed = 1


def test_owner_is_allowed_and_query_binds_ids_in_order(monkeypatch):
    conn = _Conn(row=(1,))
    monkeypatch.setattr(main, "_get_db_connection", lambda: conn)

    assert main._caller_owns_session("student@ubc.ca", _CID, _MID, _SID) is True

    sql, params = conn.executed[0]
    assert params == (_SID, "student@ubc.ca", _MID, _CID, _CID)
    assert "u.user_email = %s" in sql and "cm.status = 'active'" in sql


def test_non_owner_is_refused(monkeypatch):
    monkeypatch.setattr(main, "_get_db_connection", lambda: _Conn(row=None))
    assert main._caller_owns_session("other@ubc.ca", _CID, _MID, _SID) is False


def test_malformed_ids_or_missing_email_are_refused_without_querying(monkeypatch):
    conn = _Conn()
    monkeypatch.setattr(main, "_get_db_connection", lambda: conn)
    assert main._caller_owns_session("", _CID, _MID, _SID) is False
    assert main._caller_owns_session("s@ubc.ca", "c1", _MID, _SID) is False
    assert main._caller_owns_session("s@ubc.ca", _CID, _MID, "x' OR 1=1 --") is False
    assert conn.executed == []


def test_dropped_connection_is_retried_once_on_a_fresh_one(monkeypatch):
    _real_pg_errors(monkeypatch)
    stale = _Conn(fail_with=_PgOperationalError("server closed the connection"))
    fresh = _Conn(row=(1,))
    conns = [stale, fresh]
    monkeypatch.setattr(main, "_get_db_connection", lambda: conns.pop(0))
    monkeypatch.setattr(main, "_db_connection", stale, raising=False)

    assert main._caller_owns_session("student@ubc.ca", _CID, _MID, _SID) is True
    assert stale.closed == 1
    assert len(fresh.executed) == 1


def test_persistent_connection_failure_propagates(monkeypatch):
    _real_pg_errors(monkeypatch)
    monkeypatch.setattr(main, "_get_db_connection", lambda: _Conn(fail_with=_PgOperationalError("down")))
    with pytest.raises(_PgOperationalError):
        main._caller_owns_session("student@ubc.ca", _CID, _MID, _SID)


def test_other_query_errors_roll_back_and_propagate(monkeypatch):
    _real_pg_errors(monkeypatch)
    conn = _Conn(fail_with=_PgError("syntax"))
    monkeypatch.setattr(main, "_get_db_connection", lambda: conn)
    with pytest.raises(_PgError):
        main._caller_owns_session("student@ubc.ca", _CID, _MID, _SID)
    assert conn.rolled_back is True
