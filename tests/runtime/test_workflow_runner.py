import json
from pathlib import Path

import pytest

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.workflow import WorkflowSpec
from agent_studio.core.exceptions import (
    ToolOutputError,
    ToolTimeoutError,
    WorkflowExecutionError,
    WorkflowSpecError,
)
from agent_studio.runtime.workflow_definition import validate_workflow_definition
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.base import ToolContext
from agent_studio.tools.document.pdf_extraction.schemas import PdfExtractOutput
from agent_studio.tools.stub import CleanText, CountWords, TextPayload

WORKFLOW = Path(__file__).resolve().parents[2] / "workflows/examples/two_step_stub.yaml"
PDF_WORKFLOW = WORKFLOW.with_name("pdf_reader_only.yaml")
PDF_FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"


@pytest.fixture
def spec():
    return load_workflow(WORKFLOW)


async def test_pdf_reader_workflow_runs_against_local_pdf_fixture():
    spec = load_workflow(PDF_WORKFLOW)
    registry = build_registry()
    validate_workflow_definition(spec, registry)
    inputs = {"document": {"document_id": "fixture", "object_key": "harvest_promotional.pdf"}}
    context = ToolContext("pdf-reader-workflow-test", storage=LocalStorage(PDF_FIXTURES))

    output = PdfExtractOutput.model_validate(await run_workflow(spec, registry, inputs, context))

    assert output.document_id == "fixture"
    assert output.page_count == 2
    assert [[block.block_id for block in page.blocks] for page in output.pages] == [
        ["p1_b1"],
        ["p2_b1"],
    ]


async def test_runner_resolves_inputs_outputs_and_nested_references(spec, monkeypatch):
    count_words = CountWords.execute

    async def execute(self, inputs, context):
        assert inputs.text == "one two"
        return await count_words(self, inputs, context)

    monkeypatch.setattr(CountWords, "execute", execute)
    spec.output = {
        "first": "${steps.clean.output}",
        "rest": ["${steps.count.output.word_count}", 7],
    }
    result = await run_workflow(
        spec, build_registry(include_stubs=True), {"text": "  one\n two  "}, ToolContext("test")
    )
    assert result == {"first": {"text": "one two"}, "rest": [2, 7]}


@pytest.mark.parametrize(
    ("inputs", "message"),
    [({}, "missing"), ({"text": []}, "must match str"), ({"text": "x", "other": True}, "unknown")],
)
async def test_rejects_invalid_inputs(spec, inputs, message):
    with pytest.raises(WorkflowSpecError, match=message):
        await run_workflow(spec, build_registry(include_stubs=True), inputs, ToolContext("test"))


async def test_rejects_unknown_tool_versions_and_missing_output_fields(spec):
    registry = build_registry(include_stubs=True)
    spec.steps[1].version = "2.0.0"
    with pytest.raises(WorkflowSpecError, match=r"count.*stub\.count_words@2\.0\.0"):
        await run_workflow(spec, registry, {"text": "hello"}, ToolContext("test"))

    spec.steps[1].version = "1.0.0"
    spec.steps[1].inputs = {"text": "${steps.clean.output.missing}"}
    with pytest.raises(WorkflowSpecError, match=r"count.*missing.*no such field"):
        await run_workflow(spec, registry, {"text": "hello"}, ToolContext("test"))


async def test_conditions_only_allow_booleans_and_references(spec):
    spec.inputs["count_words"] = "bool"
    spec.steps[1].when = "${input.count_words}"
    registry = build_registry(include_stubs=True)
    assert await run_workflow(
        spec, registry, {"text": "hello", "count_words": True}, ToolContext("test")
    ) == {"text": "hello", "word_count": 1}
    spec.steps[0].when = False
    spec.output = "${input.text}"
    # Count has a valid binding, but the clean step has no output in this run.
    inputs = {"text": "hello", "count_words": False}
    assert await run_workflow(spec, registry, inputs, ToolContext("test")) == "hello"

    spec.steps[1].when = "${input.count_words} or True"
    with pytest.raises(WorkflowSpecError, match="entire value"):
        await run_workflow(spec, registry, inputs, ToolContext("test"))

    spec.steps[1].when = "${input.text}"
    with pytest.raises(WorkflowSpecError, match="when.*boolean"):
        await run_workflow(spec, registry, inputs, ToolContext("test"))


async def test_reference_to_skipped_step_is_unavailable(spec):
    spec.steps[0].when = False

    with pytest.raises(WorkflowSpecError, match=r"count.*steps\.clean\.output\.text.*unavailable"):
        await run_workflow(
            spec, build_registry(include_stubs=True), {"text": "hello"}, ToolContext("test")
        )


async def test_restores_checkpoint_prefix_after_failure(spec, monkeypatch):
    definition = spec.model_dump()
    clean_step, count_step = definition["steps"]
    definition["steps"].extend(
        [
            {**clean_step, "id": "reclean", "inputs": {"text": "${steps.clean.output.text}"}},
            {**count_step, "id": "recount", "inputs": {"text": "${steps.reclean.output.text}"}},
        ]
    )
    definition["output"]["word_count"] = "${steps.recount.output.word_count}"
    definition["output"]["original_word_count"] = "${steps.count.output.word_count}"
    spec = WorkflowSpec.model_validate(definition)
    registry = build_registry(include_stubs=True)
    inputs = {"text": "  one   two  "}
    context = ToolContext("test")
    calls = []
    saved = {}
    clean = CleanText.execute
    count = CountWords.execute

    async def track_clean(self, inputs, context):
        calls.append(("clean", inputs.text))
        result = await clean(self, inputs, context)
        if len(calls) == 3:
            return type(result).model_construct()
        return result

    async def track_count(self, inputs, context):
        calls.append(("count", inputs.text))
        return await count(self, inputs, context)

    async def save_checkpoint(step_id, output):
        saved[step_id] = output

    monkeypatch.setattr(CleanText, "execute", track_clean)
    monkeypatch.setattr(CountWords, "execute", track_count)

    with pytest.raises(WorkflowExecutionError, match="reclean.*ToolOutputError") as failure:
        await run_workflow(spec, registry, inputs, context, save_checkpoint=save_checkpoint)
    assert isinstance(failure.value.__cause__, ToolOutputError)
    assert calls == [("clean", "  one   two  "), ("count", "one two"), ("clean", "one two")]
    assert saved == {"clean": {"text": "one two"}, "count": {"word_count": 2}}

    resumed = await run_workflow(
        spec, registry, inputs, context, checkpoints=saved.copy(), save_checkpoint=save_checkpoint
    )
    assert calls[3:] == [("clean", "one two"), ("count", "one two")]
    assert list(saved) == ["clean", "count", "reclean", "recount"]
    uninterrupted = await run_workflow(spec, registry, inputs, context)
    expected = {"text": "one two", "word_count": 2, "original_word_count": 2}
    assert resumed == uninterrupted == expected


@pytest.mark.parametrize(
    ("checkpoints", "message"),
    [
        ({"clean": {"text": "hello"}, "count": {"word_count": "1"}}, "count.*invalid output"),
        ({"clean": {"text": "hello"}, "count": {}}, "count.*invalid output"),
        ({"unknown": {}}, "unknown step"),
        ({"count": {"word_count": 1}}, "clean.*missing from checkpoint prefix"),
        ({"clean": None}, "clean.*unexpected skip marker"),
        ({"clean": {"text": "private-checkpoint-value", "extra": True}}, "clean.*invalid output"),
    ],
    ids=["wrong-type", "missing-field", "unknown-step", "gap", "invalid-skip", "private-payload"],
)
async def test_invalid_checkpoints_are_rejected_before_execution(
    spec, checkpoints, message, monkeypatch
):
    calls = []
    clean = CleanText.execute
    count = CountWords.execute

    async def track_clean(self, inputs, context):
        calls.append("clean")
        return await clean(self, inputs, context)

    async def track_count(self, inputs, context):
        calls.append("count")
        return await count(self, inputs, context)

    monkeypatch.setattr(CleanText, "execute", track_clean)
    monkeypatch.setattr(CountWords, "execute", track_count)

    with pytest.raises(WorkflowSpecError, match=message) as failure:
        await run_workflow(
            spec,
            build_registry(include_stubs=True),
            {"text": "hello"},
            ToolContext("test"),
            checkpoints=checkpoints,
        )
    assert calls == []
    assert "private-checkpoint-value" not in str(failure.value)


async def test_restores_conditional_skip_with_unordered_checkpoints(spec):
    spec.inputs["run_clean"] = "bool"
    spec.steps[0].when = "${input.run_clean}"
    spec.steps[1].inputs = {"text": "${input.text}"}
    spec.output = "${steps.count.output.word_count}"
    registry = build_registry(include_stubs=True)
    inputs = {"text": "one two", "run_clean": False}
    context = ToolContext("test")

    assert (
        await run_workflow(
            spec, registry, inputs, context, checkpoints={"count": {"word_count": 2}, "clean": None}
        )
        == 2
    )
    with pytest.raises(WorkflowSpecError, match="clean.*expected a skip marker"):
        await run_workflow(spec, registry, inputs, context, checkpoints={"clean": {"text": "x"}})


@pytest.mark.parametrize(
    "invalid_passed", [None, False, 1], ids=["valid", "wrong-value", "wrong-type"]
)
async def test_pi_checkpoint_computed_fields(invalid_passed):
    spec = load_workflow(WORKFLOW.parents[1] / "pi_extraction_v3.yaml")
    spec.output["validation_passed"] = "${steps.validate.output.passed}"
    spec.output["coverage_passed"] = "${steps.coverage.output.passed}"
    fixture = json.loads((PDF_FIXTURES / "pi_multicolumn_pdf_job.json").read_text(encoding="utf-8"))
    inputs = {
        "document": {
            "document_id": fixture["document"]["document_id"],
            "object_key": "pi_extraction_multicolumn.pdf",
        },
        "taxonomy": fixture["taxonomy"],
        "required_section_codes": fixture["required_section_codes"],
    }
    registry = build_registry()
    context = ToolContext("test", storage=LocalStorage(PDF_FIXTURES))
    saved = {}

    async def save_checkpoint(step_id, output):
        saved[step_id] = output

    fresh = await run_workflow(spec, registry, inputs, context, save_checkpoint=save_checkpoint)
    if invalid_passed is not None:
        saved["validate"]["passed"] = invalid_passed
        with pytest.raises(WorkflowSpecError, match="validate.*computed field"):
            await run_workflow(spec, registry, inputs, context, checkpoints=saved)
        return

    restored = await run_workflow(spec, registry, inputs, context, checkpoints=saved)
    assert restored == fresh
    assert restored["validation_passed"] is True
    assert restored["coverage_passed"] is True


async def test_step_retries_timeouts_and_passes_config_to_tool(spec, monkeypatch):
    calls = []

    async def execute(self, inputs, context):
        calls.append(context.config)
        raise ToolTimeoutError("timed out")

    monkeypatch.setattr(CleanText, "execute", execute)
    monkeypatch.setattr(CleanText, "config_schema", TextPayload)
    spec.steps[0].retry.max_attempts = 2
    spec.steps[0].config = {"text": "yaml"}
    with pytest.raises(WorkflowExecutionError, match="clean.*2 attempts"):
        await run_workflow(
            spec, build_registry(include_stubs=True), {"text": "hello"}, ToolContext("test")
        )
    assert calls == [{"text": "yaml"}, {"text": "yaml"}]
