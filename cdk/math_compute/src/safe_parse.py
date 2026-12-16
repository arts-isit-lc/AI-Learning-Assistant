"""Safe SymPy parsing for untrusted text.

Every string the math engine turns into a SymPy object goes through
``safe_parse`` (or ``safe_parse_structured``). Never call ``parse_expr`` or
``sympify`` on input directly: SymPy's parser runs Python ``eval`` on the
transformed text, and its default namespace includes Python built-ins such as
``__import__``. A matrix entry like ``__import__(chr(111)+chr(115)).getpid()``
ran an operating-system call through ``parse_expr`` before this module existed.

Four independent checks, any one of which stops that payload:

1. A length limit.
2. A character allowlist: letters, digits, spaces and ``+ - * / ^ ( ) . ,``.
   No ``_`` (so no dunder names), no quotes (so no strings), no brackets (so
   no subscripts), no ``=`` (so no keyword arguments), and no ``.`` followed by
   a letter (so no attribute access).
3. A name allowlist: every identifier must be a listed math function or
   constant, or a short variable name. Python keywords and the parser's own
   helper names are refused.
4. ``parse_expr`` gets an explicit namespace holding only the allowed SymPy
   objects and ``__builtins__ = {}``. Without that key, Python's ``eval``
   would insert the real built-ins.
"""

from __future__ import annotations

import io
import keyword
import re
import tokenize

import sympy
from sympy.parsing.sympy_parser import parse_expr, standard_transformations

MAX_EXPRESSION_LENGTH = 500
MAX_VARIABLE_NAME_LENGTH = 8
MAX_STRUCTURE_DEPTH = 2  # a matrix: a list of rows

_WHITESPACE = re.compile(r"\s+")
_ALLOWED_CHARACTERS = re.compile(r"[0-9A-Za-z +\-*/^().,]*")
_ATTRIBUTE_ACCESS = re.compile(r"\.\s*[A-Za-z]")
_VARIABLE_NAME = re.compile(rf"[A-Za-z][A-Za-z0-9]{{0,{MAX_VARIABLE_NAME_LENGTH - 1}}}")

# Math functions and constants a student, a document formula or SymPy's own
# printed output may name. Each maps to a SymPy object; nothing here reads
# files, runs code or turns a value into a string.
_FUNCTION_NAMES = (
    "sin", "cos", "tan", "cot", "sec", "csc",
    "asin", "acos", "atan", "acot", "asec", "acsc", "atan2",
    "sinh", "cosh", "tanh", "coth", "sech", "csch",
    "asinh", "acosh", "atanh", "acoth", "asech", "acsch",
    "exp", "log", "sqrt", "cbrt", "root",
    "Abs", "sign", "floor", "ceiling", "factorial", "binomial",
    "re", "im", "arg", "conjugate", "Max", "Min",
    "gamma", "lowergamma", "uppergamma",
    "erf", "erfc", "erfi", "Ei", "Si", "Ci", "Shi", "Chi", "li",
    "polylog", "LambertW", "Heaviside", "DiracDelta",
    # Forms SymPy prints in results (verifier re-parses compute output).
    # Names with an underscore, such as exp_polar, stay refused; the verifier
    # then reports its check as skipped.
    "Piecewise", "Eq", "Ne", "Integral", "Derivative",
)
_CONSTANT_NAMES = ("pi", "E", "I", "oo", "zoo", "nan")
# Spellings the default parse_expr namespace also accepted.
_ALIASES = {"ln": sympy.log, "abs": sympy.Abs, "max": sympy.Max, "min": sympy.Min}

ALLOWED_NAMES: dict[str, object] = {
    **{name: getattr(sympy, name) for name in _FUNCTION_NAMES + _CONSTANT_NAMES},
    **_ALIASES,
}

# Names the parser's own transformations emit (auto_symbol, auto_number,
# repeated_decimals). They must be in the namespace, but input may not use them.
_PARSER_HELPERS: dict[str, object] = {
    "Symbol": sympy.Symbol,
    "Function": sympy.Function,
    "Integer": sympy.Integer,
    "Float": sympy.Float,
    "Rational": sympy.Rational,
}

# Python constants that SymPy prints inside Piecewise conditions.
_LITERAL_NAMES = frozenset({"True", "False"})


class UnsafeExpressionError(ValueError):
    """The text is not a plain math expression the engine will evaluate."""


def _namespace() -> dict[str, object]:
    # A fresh dict per call: parse_expr may add entries to the namespace.
    return {"__builtins__": {}, **ALLOWED_NAMES, **_PARSER_HELPERS}


def _identifiers(text: str) -> list[str]:
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(text).readline))
    except (tokenize.TokenError, SyntaxError) as exc:
        raise UnsafeExpressionError("expression could not be tokenized") from exc
    return [tok.string for tok in tokens if tok.type == tokenize.NAME]


def _is_allowed_name(name: str) -> bool:
    if name in ALLOWED_NAMES or name in _LITERAL_NAMES:
        return True
    if name in _PARSER_HELPERS or keyword.iskeyword(name):
        return False
    return _VARIABLE_NAME.fullmatch(name) is not None


def check_expression(text: str) -> str:
    """Return ``text`` with whitespace collapsed, or raise UnsafeExpressionError."""
    if not isinstance(text, str):
        raise UnsafeExpressionError("expression must be text")
    normalized = _WHITESPACE.sub(" ", text).strip()
    if not normalized:
        raise UnsafeExpressionError("expression is empty")
    if len(normalized) > MAX_EXPRESSION_LENGTH:
        raise UnsafeExpressionError(
            f"expression is longer than {MAX_EXPRESSION_LENGTH} characters"
        )
    if not _ALLOWED_CHARACTERS.fullmatch(normalized):
        raise UnsafeExpressionError("expression contains characters that are not allowed")
    if _ATTRIBUTE_ACCESS.search(normalized):
        raise UnsafeExpressionError("expression contains attribute access")
    for name in _identifiers(normalized):
        if not _is_allowed_name(name):
            raise UnsafeExpressionError(f"name '{name}' is not allowed")
    return normalized


def is_safe_expression(text: str) -> bool:
    try:
        check_expression(text)
    except UnsafeExpressionError:
        return False
    return True


def safe_parse(text: str, transformations=standard_transformations):
    """Parse one expression with SymPy after the checks above.

    Raises UnsafeExpressionError for refused input, and whatever parse_expr
    raises (SyntaxError, TypeError, SympifyError, ...) for input that passes
    the checks but isn't valid math. Callers already treat any exception as
    "could not parse".
    """
    expression = check_expression(text)
    return parse_expr(
        expression,
        local_dict={},
        global_dict=_namespace(),
        transformations=transformations,
    )


def safe_parse_structured(text: str):
    """Parse a scalar, a bracketed list such as ``[[a, b], [c, d]]``, or ``Matrix([...])``.

    Brackets are handled here, outside SymPy, so the parser never sees them:
    each entry between brackets and commas is parsed with ``safe_parse``.
    Lists come back as nested Python lists, as parse_expr returned them.
    """
    if not isinstance(text, str):
        raise UnsafeExpressionError("expression must be text")
    stripped = text.strip()
    if stripped.startswith("Matrix(") and stripped.endswith(")"):
        stripped = stripped[len("Matrix("):-1].strip()
    if not stripped.startswith("["):
        return safe_parse(stripped)
    if len(stripped) > MAX_EXPRESSION_LENGTH * 4:
        raise UnsafeExpressionError("expression is too long")

    value, end = _parse_list(stripped, 0, depth=1)
    if stripped[end:].strip():
        raise UnsafeExpressionError("unexpected text after the closing bracket")
    return value


def _parse_list(text: str, start: int, depth: int):
    """Parse ``[item, item, ...]`` starting at ``text[start] == '['``."""
    if depth > MAX_STRUCTURE_DEPTH:
        raise UnsafeExpressionError("lists are nested too deeply")
    items = []
    i = start + 1
    while True:
        while i < len(text) and text[i].isspace():
            i += 1
        if i >= len(text):
            raise UnsafeExpressionError("missing closing bracket")
        if text[i] == "[":
            item, i = _parse_list(text, i, depth + 1)
        else:
            j = i
            parens = 0
            while j < len(text) and not (parens == 0 and text[j] in ",]"):
                if text[j] == "[":
                    raise UnsafeExpressionError("unexpected opening bracket")
                parens += {"(": 1, ")": -1}.get(text[j], 0)
                j += 1
            item, i = safe_parse(text[i:j]), j
        items.append(item)
        while i < len(text) and text[i].isspace():
            i += 1
        if i >= len(text):
            raise UnsafeExpressionError("missing closing bracket")
        if text[i] == "]":
            return items, i + 1
        if text[i] != ",":
            raise UnsafeExpressionError("expected a comma or a closing bracket")
        i += 1
