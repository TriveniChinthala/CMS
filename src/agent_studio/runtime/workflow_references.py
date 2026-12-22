
"""Resolve workflow bindings and canonical conditions against JSON execution state."""

import ast
import operator
import re
from collections.abc import Callable, Iterator
from typing import Any

from agent_studio.contracts.workflow import REF_PATTERN
from agent_studio.core.exceptions import WorkflowSpecError

_SEGMENTS = re.compile(r"[A-Za-z_]\w*|\[(\d+)\]")
_CANONICAL_REF = re.compile(
    r"(?:inputs\.[A-Za-z_]\w*|[a-z][a-z0-9_]*\.output|item|item_index)"
    r"(?:\.[A-Za-z_]\w*|\[\d+\])*"
)
_LITERALS = {"true": True, "false": False, "null": None}
_COMPARISONS = {
    ast.Eq: operator.eq,
    ast.NotEq: operator.ne,
    ast.Lt: operator.lt,
    ast.LtE: operator.le,
    ast.Gt: operator.gt,
    ast.GtE: operator.ge,
    ast.In: lambda left, right: operator.contains(right, left),
    ast.NotIn: lambda left, right: not operator.contains(right, left),
}
_ALLOWED_AST = (
    ast.Expression,
    ast.BoolOp,
    ast.And,
    ast.Or,
    ast.UnaryOp,
    ast.Not,
    ast.Compare,
    *_COMPARISONS,
    ast.Attribute,
    ast.Subscript,
    ast.Name,
    ast.Load,
    ast.Constant,
)

type ReferencePath = tuple[str | int, ...]


def reference_path(value: str, *, canonical: bool, allow_item: bool = False) -> ReferencePath:
    match = REF_PATTERN.fullmatch(value.strip())
    if match is None:
        raise WorkflowSpecError("References must occupy an entire value")
    if not canonical:
        return tuple(match[1].strip().split("."))
    target = match[1]
    if not _CANONICAL_REF.fullmatch(target):
        raise WorkflowSpecError(f"Invalid canonical workflow reference '{value}'")
    parts = tuple(
        int(segment[1]) if segment[1] else segment[0] for segment in _SEGMENTS.finditer(target)
    )
    return _canonical_path(parts, allow_item=allow_item)


def _canonical_path(parts: ReferencePath, *, allow_item: bool = False) -> ReferencePath:
    if len(parts) >= 2 and parts[0] == "inputs" and isinstance(parts[1], str):
        return ("input", *parts[1:])
    if len(parts) >= 2 and parts[0] != "inputs" and parts[1] == "output":
        return ("steps", *parts)
    if allow_item and parts and parts[0] == "item":
        return ("item", *parts[1:])
    if allow_item and parts == ("item_index",):
        return ("item_index",)
    raise WorkflowSpecError("Canonical references must name a workflow input or a step output")


def resolve_path(path: ReferencePath, state: dict[str, Any]) -> Any:
    value: Any = state
    for segment in path:
        if isinstance(value, dict) and isinstance(segment, str) and segment in value:
            value = value[segment]
        elif isinstance(value, list) and type(segment) is int and 0 <= segment < len(value):
            value = value[segment]
        else:
            target = ".".join(map(str, path))
            raise WorkflowSpecError(f"Workflow reference '${{{target}}}' is unavailable")
    return value


def _condition(expression: str) -> ast.expr:
    match = REF_PATTERN.fullmatch(expression.strip())
    if match is None or "${" in match[1]:
        raise WorkflowSpecError("'when' must be a safe expression wrapped in ${...}")
    try:
        tree = ast.parse(match[1].strip(), mode="eval")
    except (SyntaxError, ValueError, RecursionError):
        raise WorkflowSpecError("Invalid 'when' expression") from None
    for node in ast.walk(tree):
        if not isinstance(node, _ALLOWED_AST) or (
            isinstance(node, ast.Attribute) and node.attr.startswith("_")
        ):
            raise WorkflowSpecError("Unsafe construct in 'when' expression")
        if isinstance(node, ast.Constant) and type(node.value) not in (
            bool,
            int,
            float,
            str,
            type(None),
        ):
            raise WorkflowSpecError("'when' literals must be JSON values")
    return tree.body


def _access(node: ast.expr) -> tuple[str | ast.expr, ...]:
    if isinstance(node, ast.Name):
        return (node.id,)
    if isinstance(node, ast.Attribute):
        return (*_access(node.value), node.attr)
    if isinstance(node, ast.Subscript):
        return (*_access(node.value), node.slice)
    raise WorkflowSpecError("'when' access must start from a workflow input or step output")


def condition_paths(expression: str, *, allow_item: bool = False) -> Iterator[ReferencePath]:
    """Validate the expression and report each statically known reference prefix."""

    def visit(node: ast.AST) -> Iterator[ReferencePath]:
        if isinstance(node, ast.Name) and node.id in _LITERALS:
            return
        if isinstance(node, (ast.Name, ast.Attribute, ast.Subscript)):
            path: list[str | int] = []
            dynamic = False
            for part in _access(node):
                if isinstance(part, ast.Constant) and type(part.value) in (int, str):
                    part = part.value
                if isinstance(part, ast.expr):
                    yield from visit(part)
                    dynamic = True
                elif not dynamic:
                    path.append(part)
            yield _canonical_path(tuple(path), allow_item=allow_item)
        else:
            for child in ast.iter_child_nodes(node):
                yield from visit(child)

    yield from visit(_condition(expression))


def evaluate_condition(
    expression: str, resolve: Callable[[ReferencePath], Any], *, allow_item: bool = False
) -> bool:
    def evaluate(node: ast.expr) -> Any:
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.Name) and node.id in _LITERALS:
            return _LITERALS[node.id]
        if isinstance(node, (ast.Name, ast.Attribute, ast.Subscript)):
            parts = tuple(
                evaluate(part) if isinstance(part, ast.expr) else part for part in _access(node)
            )
            if any(type(part) not in (str, int) for part in parts):
                raise WorkflowSpecError("'when' index must be a string or integer")
            return resolve(_canonical_path(parts, allow_item=allow_item))
        if isinstance(node, ast.BoolOp):
            for item in node.values[:-1]:
                result = evaluate(item)
                if bool(result) == isinstance(node.op, ast.Or):
                    return result
            return evaluate(node.values[-1])
        if isinstance(node, ast.UnaryOp):
            return not evaluate(node.operand)
        if isinstance(node, ast.Compare):
            left = evaluate(node.left)
            for op, comparator in zip(node.ops, node.comparators, strict=True):
                right = evaluate(comparator)
                if not _COMPARISONS[type(op)](left, right):
                    return False
                left = right
            return True
        raise WorkflowSpecError("Unsupported 'when' expression")

    try:
        value = evaluate(_condition(expression))
    except TypeError:
        raise WorkflowSpecError("Incompatible operands in 'when' expression") from None
    if not isinstance(value, bool):
        raise WorkflowSpecError("'when' must evaluate to a boolean")
    return value
