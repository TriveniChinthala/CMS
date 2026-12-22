"""Checks every workflow file against the real tool schemas, before any tool exists."""

import types
from pathlib import Path
from typing import Union, get_args, get_origin

import pytest
from pydantic import ValidationError

from agent_studio.bootstrap import build_registry
from agent_studio.contracts.document import DocumentRef, NormalizedDocument
from agent_studio.contracts.section import Section, SectionTaxonomy
from agent_studio.contracts.workflow import REF_PATTERN, WorkflowSpec, extract_refs
from agent_studio.core.exceptions import WorkflowSpecError
from agent_studio.runtime.workflow_definition import validate_workflow_definition
from agent_studio.runtime.workflow_loader import load_workflow

WORKFLOW_DIR = Path(__file__).resolve().parents[2] / "workflows"
FILES = sorted(WORKFLOW_DIR.glob("*.yaml"))

INPUT_TYPES = {
    "DocumentRef": DocumentRef,
    "NormalizedDocument": NormalizedDocument,
    "SectionTaxonomy": SectionTaxonomy,
    "list[Section]": list[Section],
    "list[str]": list[str],
}


def strip_optional(tp):
    if get_origin(tp) in (Union, types.UnionType):
        args = [a for a in get_args(tp) if a is not type(None)]
        return args[0] if len(args) == 1 else tp
    return tp


def compatible(src, dst) -> bool:
    src, dst = strip_optional(src), strip_optional(dst)
    if get_origin(src) is list and get_origin(dst) is list:
        return compatible(get_args(src)[0], get_args(dst)[0])
    if isinstance(src, type) and isinstance(dst, type):
        return issubclass(src, dst)
    return src == dst


def resolve_type(spec: WorkflowSpec, step_tools: dict, ref: str):
    parts = ref.split(".")
    if parts[0] == "input":
        return INPUT_TYPES[spec.inputs[parts[1]]]
    tp = step_tools[parts[1]].output_schema
    for field in parts[3:]:
        assert field in tp.model_fields, f"'{field}' is not a field of {tp.__name__}"
        tp = tp.model_fields[field].annotation
    return tp


@pytest.mark.parametrize("path", FILES, ids=lambda p: p.name)
def test_workflow_matches_tool_contracts(path):
    spec = load_workflow(path)
    registry = build_registry()
    step_tools = {step.id: registry.get(step.tool, step.version) for step in spec.steps}
    for step in spec.steps:
        in_model = step_tools[step.id].input_schema
        for key, value in step.inputs.items():
            assert key in in_model.model_fields, f"{step.id}: '{key}' not an input of {step.tool}"
            whole = isinstance(value, str) and REF_PATTERN.fullmatch(value.strip())
            if whole:
                src = resolve_type(spec, step_tools, whole.group(1).strip())
                dst = in_model.model_fields[key].annotation
                assert compatible(src, dst), f"{step.id}.{key}: {src} does not fit {dst}"
        required = {n for n, f in in_model.model_fields.items() if f.is_required()}
        assert required <= set(step.inputs), f"{step.id}: missing {required - set(step.inputs)}"
    for ref in extract_refs(spec.output):
        resolve_type(spec, step_tools, ref)


def test_both_use_cases_exist():
    assert {p.stem for p in FILES} >= {"pi_extraction", "harvest_claims"}


def test_forward_reference_rejected(tmp_path):
    bad = tmp_path / "bad.yaml"
    bad.write_text(
        "id: x\nversion: 1\ninputs: {a: DocumentRef}\n"
        "steps:\n  - {id: one, tool: a.b, version: '1.0.0', inputs: {x: '${steps.two.output}'}}\n"
        "  - {id: two, tool: a.b, version: '1.0.0'}\noutput: '${steps.two.output}'\n"
    )
    with pytest.raises(WorkflowSpecError):
        load_workflow(bad)


def test_duplicate_step_ids_rejected():
    spec = load_workflow(WORKFLOW_DIR / "examples/two_step_stub.yaml").model_dump()
    spec["steps"][1]["id"] = spec["steps"][0]["id"]

    with pytest.raises(ValidationError, match="duplicate step id"):
        WorkflowSpec.model_validate(spec)


def test_unpinned_tool_version_rejected():
    with pytest.raises(ValidationError):
        WorkflowSpec.model_validate(
            {
                "id": "x",
                "version": 1,
                "inputs": {},
                "steps": [{"id": "a", "tool": "a.b", "version": "latest"}],
                "output": "x",
            }
        )


@pytest.mark.parametrize(
    ("step_id", "field", "value", "valid"),
    [
        (
            "extract",
            "document",
            {
                "document_id": "${input.document.document_id}",
                "object_key": "fixture.pdf",
            },
            True,
        ),
        (
            "extract",
            "document",
            {
                "document_id": ["${input.document.document_id}"],
                "object_key": "fixture.pdf",
            },
            False,
        ),
        ("coverage", "required_codes", ["${input.code}", "4.8"], True),
        ("coverage", "required_codes", [["${input.code}"]], False),
        ("validate", "sections", "${steps.sections.output.sections}", True),
        ("validate", "sections", None, True),
        ("validate", "sections", {"items": "${steps.sections.output.sections}"}, False),
    ],
    ids=[
        "nested-object",
        "bad-object-field",
        "bound-list",
        "bad-list-item",
        "optional-list-reference",
        "optional-none-literal",
        "bad-optional-shape",
    ],
)
def test_semantic_validation_of_nested_and_optional_bindings(step_id, field, value, valid):
    spec = load_workflow(WORKFLOW_DIR / "pi_extraction_v3.yaml")
    spec.inputs["code"] = "str"
    step = next(step for step in spec.steps if step.id == step_id)
    step.inputs[field] = value
    registry = build_registry()
    if valid:
        validate_workflow_definition(spec, registry)
    else:
        with pytest.raises(WorkflowSpecError, match=f"{step_id}.*{field}.*container shape"):
            validate_workflow_definition(spec, registry)
