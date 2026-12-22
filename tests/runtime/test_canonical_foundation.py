import json
from asyncio import sleep
from hashlib import sha256
from pathlib import Path
from unittest.mock import Mock

import pytest

from agent_studio.bootstrap import build_registry, build_yaml_job_runner
from agent_studio.contracts.canonical_workflow import CanonicalWorkflowSpec
from agent_studio.contracts.workflow import WorkflowSpec
from agent_studio.core.config import Settings
from agent_studio.core.exceptions import (
    DuplicateToolError,
    RetryableWorkflowError,
    ToolConfigError,
    ToolInputError,
    ToolNotFoundError,
    ToolOutputError,
    WorkflowSpecError,
)
from agent_studio.ports.job_store import Job
from agent_studio.runtime.executor import execute_tool
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.base import BaseTool, ToolContext
from agent_studio.tools.pharma.coverage_validation.canonical_tool import CoverageValidatorTool

EXAMPLES = Path(__file__).resolve().parents[2] / "workflows" / "examples"
COVERAGE = "coverage_validator"
VERSION = "1.0.0"
CONTEXT = ToolContext(job_id="canonical-test", tenant_id=12, fencing_token="90", attempt=3)
INPUTS = {"page_count": 2, "processed_pages": [1, 2]}


def test_canonical_catalog_pin_and_metadata():
    registry = build_registry()
    tool = registry.get(COVERAGE, VERSION)
    assert isinstance(tool, BaseTool)
    assert isinstance(tool, CoverageValidatorTool)
    assert registry.has(COVERAGE)
    assert (COVERAGE, VERSION) in registry.registered_versions()
    assert registry.production_keys() == ["coverage_validator@1.0.0"]
    assert "coverage.validate@1.0.0" in registry.keys()
    metadata = registry.describe_one(COVERAGE, VERSION)
    assert metadata["metadata_sha256"] == (
        "7576cdfe164f8b89f83179e41470c0d402a9fad6f62de83f8b04eeface0eb1b4"
    )
    registry.verify_immutable(COVERAGE, VERSION, metadata)
    metadata["input_schema"]["properties"].clear()
    with pytest.raises(DuplicateToolError, match="immutable"):
        registry.verify_immutable(COVERAGE, VERSION, metadata)
    assert registry.describe_one(COVERAGE, VERSION)["input_schema"]["required"] == ["page_count"]
    with pytest.raises(DuplicateToolError, match="coverage_validator@1.0.0"):
        registry.register(CoverageValidatorTool())
    with pytest.raises(ToolNotFoundError):
        registry.get(COVERAGE, "2.0.0")
    assert not registry.has("human_approval")


async def test_canonical_invocation_validates_input_config_and_output(monkeypatch):
    registry = build_registry()
    output = await execute_tool(registry, COVERAGE, VERSION, INPUTS, CONTEXT)
    assert output.complete is True
    assert output.page_coverage_ratio == 1.0
    with pytest.raises(ToolInputError):
        await execute_tool(registry, COVERAGE, VERSION, {"page_count": -1}, CONTEXT)
    with pytest.raises(ToolConfigError):
        await execute_tool(
            registry, COVERAGE, VERSION, INPUTS, ToolContext("test", config={"extra": True})
        )

    async def invalid_result(self, config, data, ctx):
        return {"expected_pages": [1, 2]}  # Missing the required complete flag.

    monkeypatch.setattr(CoverageValidatorTool, "run", invalid_result)
    with pytest.raises(ToolOutputError):
        await execute_tool(registry, COVERAGE, VERSION, INPUTS, CONTEXT)


async def test_canonical_timeout_uses_existing_retryable_path(monkeypatch):
    async def slow(self, config, data, ctx):
        await sleep(60)

    monkeypatch.setattr(CoverageValidatorTool, "run", slow)
    monkeypatch.setattr(CoverageValidatorTool, "timeout_seconds", 0.01)
    with pytest.raises(RetryableWorkflowError, match="audit.*after 1 attempts"):
        await run_workflow(
            load_workflow(EXAMPLES / "canonical_coverage.yaml"),
            build_registry(),
            INPUTS,
            CONTEXT,
        )


async def test_canonical_workflow_references_restore_and_context(monkeypatch):
    spec = load_workflow(EXAMPLES / "canonical_coverage.yaml")
    assert isinstance(spec, CanonicalWorkflowSpec)
    calls = []
    checkpoints = {}
    run = CoverageValidatorTool.run

    async def track(tool, config, data, ctx):
        assert (ctx.execution_id, ctx.job_id, ctx.tenant_id, ctx.fencing_token, ctx.attempt) == (
            "canonical-test",
            "canonical-test",
            12,
            "90",
            3,
        )
        calls.append((ctx.step_id, data.expected_pages))
        return await run(tool, config, data, ctx)

    async def save(step_id, output):
        checkpoints[step_id] = output

    monkeypatch.setattr(CoverageValidatorTool, "run", track)
    registry = build_registry()
    result = await run_workflow(spec, registry, INPUTS, CONTEXT, save_checkpoint=save)
    assert calls == [("audit", None), ("verify", [1, 2])]
    assert result == {"first_expected_page": 1, "coverage": checkpoints["verify"]}
    assert result["coverage"]["complete"] is True

    calls.clear()
    assert (
        await run_workflow(
            spec, registry, INPUTS, CONTEXT, checkpoints={"audit": checkpoints["audit"]}
        )
        == result
    )
    assert calls == [("verify", [1, 2])]

    calls.clear()
    corrupt = {**checkpoints["audit"], "complete": "true"}
    with pytest.raises(WorkflowSpecError, match="invalid output"):
        await run_workflow(spec, registry, INPUTS, CONTEXT, checkpoints={"audit": corrupt})
    with pytest.raises(WorkflowSpecError, match="checkpoint prefix"):
        await run_workflow(
            spec, registry, INPUTS, CONTEXT, checkpoints={"verify": checkpoints["verify"]}
        )
    assert not calls


async def test_canonical_whole_input_and_safe_compound_skip():
    spec = load_workflow(EXAMPLES / "canonical_coverage.yaml")
    raw = spec.model_dump(by_alias=True, exclude_unset=True)
    raw["inputs"]["request"] = "object"
    raw["inputs"]["index"] = "integer"
    raw["steps"][0]["input"] = "${inputs.request}"
    raw["steps"][1]["when"] = (
        "${audit.output.complete and audit.output.expected_pages[inputs.index] == 1}"
    )
    raw["outputs"] = "${audit.output}"
    spec = CanonicalWorkflowSpec.model_validate(raw)
    results = {}

    async def save(step_id, output):
        results[step_id] = output

    registry = build_registry()
    inputs = {**INPUTS, "request": INPUTS, "index": 0}
    await run_workflow(spec, registry, inputs, CONTEXT, save_checkpoint=save)
    assert results["verify"]["complete"] is True

    inputs["request"] = {"page_count": 2, "processed_pages": [2]}
    inputs["index"] = 99  # The first operand is false, so the index is never accessed.
    fresh = await run_workflow(spec, registry, inputs, CONTEXT, save_checkpoint=save)
    assert results["verify"] is None
    restored = await run_workflow(spec, registry, inputs, CONTEXT, checkpoints=results)
    assert restored == fresh


@pytest.mark.parametrize(
    ("rewrite", "message"),
    [
        (lambda raw: raw["steps"][0].pop("tool_version"), "tool_version"),
        (lambda raw: raw["steps"][0].update(tool_version="9.0.0"), "not registered"),
        (lambda raw: raw["steps"][0].update(config={"unknown": 1}), "Configuration is invalid"),
        (
            lambda raw: raw["steps"][0]["input"].update(page_count="${verify.output.complete}"),
            "forward",
        ),
        (lambda raw: raw["steps"][0].update(when="${inputs.page_count.bit_length()}"), "Unsafe"),
        (lambda raw: raw["steps"][0].update(when="${inputs.page_count.__class__}"), "Unsafe"),
        (
            lambda raw: raw["steps"][0]["input"].update(page_count="${input.page_count}"),
            "Invalid canonical",
        ),
    ],
)
async def test_canonical_invalid_definitions_fail_before_tools(
    rewrite, message, tmp_path, monkeypatch
):
    raw = load_workflow(EXAMPLES / "canonical_coverage.yaml").model_dump(
        by_alias=True, exclude_unset=True
    )
    rewrite(raw)
    path = tmp_path / "invalid.yaml"
    path.write_text(json.dumps(raw), encoding="utf-8")

    async def never(*args):
        pytest.fail("Invalid workflow invoked a tool")

    monkeypatch.setattr(CoverageValidatorTool, "run", never)
    with pytest.raises(WorkflowSpecError, match=message):
        await run_workflow(load_workflow(path), build_registry(), INPUTS, CONTEXT)


def test_canonical_yaml_rejects_duplicate_keys(tmp_path):
    canonical = (EXAMPLES / "canonical_coverage.yaml").read_text(encoding="utf-8")
    path = tmp_path / "duplicate.yaml"
    path.write_text(canonical + "schema_version: 1\n", encoding="utf-8")
    with pytest.raises(WorkflowSpecError, match="duplicate"):
        load_workflow(path)


async def test_published_legacy_definition_keeps_original_checkpoint_digest():
    spec = load_workflow(EXAMPLES / "two_step_stub.yaml")
    assert isinstance(spec, WorkflowSpec)
    definition = json.dumps(spec.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
    digest = sha256(definition.encode("utf-8")).hexdigest()
    registry = build_registry(include_stubs=True)
    checkpoints = {}

    async def save(step, payload):
        checkpoints[step] = payload

    inputs = {"text": " one   two "}
    expected = await run_workflow(spec, registry, inputs, CONTEXT, save_checkpoint=save)
    store = Mock()
    store.get_workflow.return_value = WorkflowSpec.model_validate_json(definition)
    store.load_checkpoints.return_value = checkpoints
    job = Job(
        job_id="legacy-job",
        workflow_id=spec.id,
        workflow_version=spec.version,
        published_workflow_version=spec.version,
        inputs=inputs,
        status="running",
        attempts=1,
        result=None,
        error=None,
    )
    runner = build_yaml_job_runner(Settings(env="local"), [], store, include_stubs=True)
    assert await runner(job) == {"workflow": spec.id, "version": spec.version, "output": expected}
    store.get_workflow.assert_called_once_with(spec.id, spec.version)
    store.load_checkpoints.assert_called_once_with(job, digest)
    store.save_checkpoint.assert_not_called()
