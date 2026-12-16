"""Security tests: untrusted text must never run Python code through SymPy.

Regression for the 2026-12-15 finding: SymPy's parse_expr runs Python eval with
a namespace that includes the built-ins, and a matrix entry such as
``__import__(chr(111)+chr(115)).getpid()`` returned the process id through the
determinant path. Every parse in the engine now goes through safe_parse.
"""

import os

import pytest

sympy = pytest.importorskip("sympy")

import handler as handler_mod  # noqa: E402
import safe_parse as safe_parse_mod  # noqa: E402
from compare import compare_expressions  # noqa: E402
from compute import execute_computation  # noqa: E402
from parser import ParseResult  # noqa: E402
from rewrite_rules import validate_final_answer, validate_step  # noqa: E402
from safe_parse import (  # noqa: E402
    MAX_EXPRESSION_LENGTH,
    UnsafeExpressionError,
    is_safe_expression,
    safe_parse,
    safe_parse_structured,
)

REPORTED_PAYLOAD = "__import__(chr(111)+chr(115)).getpid()"

# Each would reach Python built-ins, attributes or strings if parsed unguarded.
CODE_PAYLOADS = [
    REPORTED_PAYLOAD,
    "__import__('os').system('id')",
    "x.__class__",
    "(x).func",
    "x . func",
    "x.atoms",
    "1 .real",
    "Symbol(x)",
    "Function(x)(y)",
    "[c for c in x]",
    "x[0]",
    "lambda x: x",
    "x if y else z",
    "not x",
    "x and y",
    "open('f')",
    '"abc"',
    "x; y",
    "x = 1",
    "sin(x, evaluate=False)",
    "x @ y",
    "x\\y",
    "`x`",
    "x!",
    "averylongname",
    "é + 1",
]


class _FakeContext:
    function_name = "math-compute"
    function_version = "$LATEST"
    invoked_function_arn = "arn:aws:lambda:ca-central-1:0:function:math-compute"
    memory_limit_in_mb = 256
    aws_request_id = "test-req"
    log_group_name = "/aws/lambda/math-compute"
    log_stream_name = "stream"

    def get_remaining_time_in_millis(self):
        return 30000


class TestRefusesCode:
    @pytest.mark.parametrize("payload", CODE_PAYLOADS)
    def test_payload_is_refused(self, payload):
        with pytest.raises(UnsafeExpressionError):
            safe_parse(payload)
        assert not is_safe_expression(payload)

    def test_length_limit(self):
        with pytest.raises(UnsafeExpressionError):
            safe_parse("x+" * MAX_EXPRESSION_LENGTH + "x")

    def test_non_text_is_refused(self):
        with pytest.raises(UnsafeExpressionError):
            safe_parse(123)

    def test_namespace_has_no_builtins(self):
        namespace = safe_parse_mod._namespace()
        assert namespace["__builtins__"] == {}
        for name in ("__import__", "eval", "exec", "open", "getattr", "chr",
                     "sympify", "lambdify", "srepr", "sstr", "Lambda"):
            assert name not in namespace

    @pytest.mark.parametrize("name", ["chr", "eval", "exec", "open", "getattr", "sympify", "lambdify", "sstr"])
    def test_python_and_sympy_helpers_are_only_symbols(self, name):
        # Short names are allowed as variables, but they never resolve to the
        # built-in or SymPy helper: they become an undefined SymPy function.
        result = safe_parse(f"{name}(x)")
        assert isinstance(result, sympy.core.function.AppliedUndef)
        assert str(result.func) == name


class TestEntryPointsRefuseThePayload:
    def test_handler_compute_path(self):
        resp = handler_mod.handler(
            {"raw_input": f"find the determinant of [[{REPORTED_PAYLOAD},0],[0,1]]"},
            _FakeContext(),
        )
        assert resp["status"] == "failed"
        assert resp["answer"] is None
        assert str(os.getpid()) not in str(resp)

    def test_compute_refuses_even_without_the_validator(self):
        # compute.py must not rely on the validator having run first.
        parsed = ParseResult(
            success=True,
            operation="determinant",
            object_type="matrix",
            matrix_values=[[REPORTED_PAYLOAD, "0"], ["0", "1"]],
        )
        result = execute_computation(parsed)
        assert not result.success
        assert result.failure_reason == "parse_error"

    def test_compute_expression_path(self):
        parsed = ParseResult(
            success=True,
            operation="derivative",
            object_type="expression",
            expression_str=REPORTED_PAYLOAD,
        )
        result = execute_computation(parsed)
        assert not result.success
        assert result.failure_reason == "parse_error"

    def test_handler_compare_path(self):
        resp = handler_mod.handler(
            {"operation": "compare_expressions", "left": REPORTED_PAYLOAD, "right": "x"},
            _FakeContext(),
        )
        assert resp["comparison"]["equivalent"] is None
        assert str(os.getpid()) not in str(resp)

    def test_compare_equation_side(self):
        result = compare_expressions(f"y = {REPORTED_PAYLOAD}", "y = 1")
        assert result["equivalent"] is None

    def test_rewrite_rules(self):
        ok, _ = validate_final_answer(REPORTED_PAYLOAD, "3")
        assert not ok
        ok, _ = validate_step("", f"[[{REPORTED_PAYLOAD}, 1]]", "[[1, 1]]")
        assert not ok


class TestStillParsesMath:
    @pytest.mark.parametrize("text, expected", [
        ("2*x + 1", "2*x + 1"),
        ("x**2 - 4*x + 3", "x**2 - 4*x + 3"),
        ("sqrt(2)/2", "sqrt(2)/2"),
        ("1.5*x", "1.5*x"),
        ("1e3", "1000.00000000000"),
        ("ln(x) + abs(y)", "log(x) + Abs(y)"),
        ("max(a, b)", "Max(a, b)"),
        ("E**(I*pi)", "-1"),
        ("theta + alpha2", "alpha2 + theta"),
        ("  x   +\n  1 ", "x + 1"),
    ])
    def test_expression(self, text, expected):
        assert str(safe_parse(text)) == expected

    def test_tuple(self):
        assert safe_parse("3, 1") == (3, 1)

    def test_sympy_printed_forms_round_trip(self):
        x, n = sympy.symbols("x n")
        for value in (
            sympy.integrate(x**n, x),           # Piecewise with Ne(...) and True
            sympy.integrate(sympy.exp(-x**2), x),  # erf, sqrt, pi
            sympy.integrate(sympy.sin(x) / x, x),  # Si
            sympy.integrate(x**x, x),           # unevaluated Integral
            sympy.diff(sympy.Abs(x), x),        # Derivative, re, im, sign
        ):
            assert str(safe_parse(str(value))) == str(value)


class TestStructured:
    def test_matrix_list(self):
        assert safe_parse_structured("[[2, 1], [1, 2]]") == [[2, 1], [1, 2]]

    def test_matrix_wrapper(self):
        a = sympy.Symbol("a")
        assert safe_parse_structured("Matrix([[a, 1], [sin(a), 2]])") == [[a, 1], [sympy.sin(a), 2]]

    def test_scalar_falls_through(self):
        assert safe_parse_structured("x + 1") == sympy.Symbol("x") + 1

    @pytest.mark.parametrize("text", [
        f"[[{REPORTED_PAYLOAD}, 0]]",
        "[[[1]]]",
        "[1, 2",
        "[1] + x",
        "[(1, ]",
    ])
    def test_refused(self, text):
        with pytest.raises(UnsafeExpressionError):
            safe_parse_structured(text)

    def test_invalid_entry_syntax_still_raises(self):
        # Passes the safety checks, but isn't valid math: SymPy's own error.
        with pytest.raises(SyntaxError):
            safe_parse_structured("[1 2]")

    def test_structured_step_comparison_still_works(self):
        ok, _ = validate_step("", "[[x + 1, 0], [0, 1]]", "[[1 + x, 0], [0, 1]]")
        assert ok
