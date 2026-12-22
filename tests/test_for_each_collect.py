import pytest
from pydantic import BaseModel

from agent_studio.contracts.canonical_workflow import FOR_EACH_MAX_ITEMS, CanonicalWorkflowSpec
from agent_studio.core.exceptions import ToolInputError, WorkflowExecutionError, WorkflowSpecError
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.runtime.workflow_definition import validate_workflow_definition
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.base import BaseTool, ToolContext


class DocItem(BaseModel):
    document_id: str
    text: str


class ExtractOut(BaseModel):
    document_id: str
    claims: list[dict]


class FakeExtractTool(BaseTool):
    name = "fake_extract"
    version = "1.0.0"
    description = "Deterministic test extractor"
    input_model = DocItem
    output_model = ExtractOut

    def __init__(self, calls: list[str], fail_id: str | None = None):
        self.calls = calls
        self.fail_id = fail_id

    async def run(self, config, data: DocItem, ctx: ToolContext) -> ExtractOut:
        self.calls.append(data.document_id)
        if data.document_id == self.fail_id:
            raise ToolInputError(f"Simulated failure for {data.document_id}")
        return ExtractOut(
            document_id=data.document_id,
            claims=[{"claim_id": f"{data.document_id}-c1", "text": data.text}],
        )


class SummarizeInput(BaseModel):
    claims: list[dict]


class SummarizeOut(BaseModel):
    total: int
    claims: list[dict]


class FakeSummarizeTool(BaseTool):
    name = "fake_summarize"
    version = "1.0.0"
    description = "Deterministic test summarizer"
    input_model = SummarizeInput
    output_model = SummarizeOut

    async def run(self, config, data: SummarizeInput, ctx: ToolContext) -> SummarizeOut:
        return SummarizeOut(total=len(data.claims), claims=data.claims)


def _registry(calls: list[str], fail_id: str | None = None) -> ToolRegistry:
    reg = ToolRegistry(enforce_approved_names=False)
    reg.register(FakeExtractTool(calls, fail_id=fail_id))
    reg.register(FakeSummarizeTool())
    return reg


def _base_spec(on_error: str = "fail") -> dict:
    return {
        "agent": "multi-doc-test",
        "schema_version": 1,
        "version": 1,
        "trigger": {"type": "manual", "feature": "multi_doc_test"},
        "inputs": {"documents": "array"},
        "steps": [
            {
                "id": "process_docs",
                "type": "for_each",
                "for_each": "${inputs.documents}",
                "on_error": on_error,
                "steps": [
                    {
                        "id": "extract",
                        "type": "fake_extract",
                        "tool_version": "1.0.0",
                        "input": {
                            "document_id": "${item.document_id}",
                            "text": "${item.text}",
                        },
                    }
                ],
                "output": {
                    "document_id": "${item.document_id}",
                    "claims": "${extract.output.claims}",
                },
            },
            {
                "id": "collect_claims",
                "type": "collect",
                "input": {
                    "from": "${process_docs.output.items}",
                    "field": "claims",
                    "flatten": True,
                    "tag_source_index": True,
                },
            },
            {
                "id": "summarize",
                "type": "fake_summarize",
                "tool_version": "1.0.0",
                "input": {"claims": "${collect_claims.output.items}"},
            },
        ],
        "outputs": "${summarize.output}",
    }


@pytest.mark.asyncio
async def test_for_each_collect_multiple_documents():
    calls: list[str] = []
    spec = CanonicalWorkflowSpec.model_validate(_base_spec())
    reg = _registry(calls)
    result = await run_workflow(
        spec,
        reg,
        {
            "documents": [
                {"document_id": "d1", "text": "Claim one"},
                {"document_id": "d2", "text": "Claim two"},
            ]
        },
        ToolContext(job_id="j1"),
    )
    assert calls == ["d1", "d2"]
    assert result["total"] == 2
    assert result["claims"][0]["source_index"] == 0
    assert result["claims"][1]["source_index"] == 1


@pytest.mark.asyncio
async def test_for_each_collect_empty_array():
    calls: list[str] = []
    spec = CanonicalWorkflowSpec.model_validate(_base_spec())
    result = await run_workflow(
        spec, _registry(calls), {"documents": []}, ToolContext(job_id="j2")
    )
    assert calls == []
    assert result == {"total": 0, "claims": []}


@pytest.mark.asyncio
async def test_for_each_skip_item_partial_failure():
    calls: list[str] = []
    spec = CanonicalWorkflowSpec.model_validate(_base_spec(on_error="skip_item"))
    result = await run_workflow(
        spec,
        _registry(calls, fail_id="d2"),
        {
            "documents": [
                {"document_id": "d1", "text": "OK 1"},
                {"document_id": "d2", "text": "Boom"},
                {"document_id": "d3", "text": "OK 3"},
            ]
        },
        ToolContext(job_id="j3"),
    )
    assert calls == ["d1", "d2", "d3"]
    assert result["total"] == 2
    assert [c["claim_id"] for c in result["claims"]] == ["d1-c1", "d3-c1"]


@pytest.mark.asyncio
async def test_for_each_fail_policy_aborts():
    calls: list[str] = []
    spec = CanonicalWorkflowSpec.model_validate(_base_spec(on_error="fail"))
    with pytest.raises(WorkflowExecutionError):
        await run_workflow(
            spec,
            _registry(calls, fail_id="d2"),
            {
                "documents": [
                    {"document_id": "d1", "text": "OK 1"},
                    {"document_id": "d2", "text": "Boom"},
                    {"document_id": "d3", "text": "Never"},
                ]
            },
            ToolContext(job_id="j4"),
        )
    assert calls == ["d1", "d2"]


@pytest.mark.asyncio
async def test_for_each_per_item_checkpoint_resume():
    calls: list[str] = []
    saved: dict[str, dict[str, dict]] = {}

    async def save_item(group_id: str, idx: int, payload: dict) -> None:
        saved.setdefault(group_id, {})[str(idx)] = payload

    spec = CanonicalWorkflowSpec.model_validate(_base_spec())
    validate_workflow_definition(spec, _registry(calls))
    from agent_studio.runtime.workflow_runner import _run_validated_workflow

    pre_saved = {
        "process_docs": {
            "0": {
                "document_id": "d1",
                "claims": [{"claim_id": "d1-c1", "text": "From checkpoint"}],
            }
        }
    }
    result = await _run_validated_workflow(
        spec,
        _registry(calls),
        {
            "documents": [
                {"document_id": "d1", "text": "Should not rerun"},
                {"document_id": "d2", "text": "Fresh run"},
            ]
        },
        ToolContext(job_id="j5"),
        item_checkpoints=pre_saved,
        save_item_checkpoint=save_item,
    )
    assert calls == ["d2"]
    assert result["total"] == 2
    assert result["claims"][0]["text"] == "From checkpoint"
    assert "1" in saved["process_docs"]


def test_nested_for_each_rejected():
    bad = _base_spec()
    bad["steps"][0]["steps"].append(
        {
            "id": "nested",
            "type": "for_each",
            "for_each": "${item.sub}",
            "steps": [{"id": "inner", "type": "fake_extract", "tool_version": "1.0.0"}],
            "output": "${inner.output}",
        }
    )
    with pytest.raises(Exception):
        CanonicalWorkflowSpec.model_validate(bad)


@pytest.mark.asyncio
async def test_for_each_enforces_max_items_bound():
    calls: list[str] = []
    spec = CanonicalWorkflowSpec.model_validate(_base_spec())
    docs = [{"document_id": f"d{i}", "text": "x"} for i in range(FOR_EACH_MAX_ITEMS + 1)]
    with pytest.raises(WorkflowSpecError, match="exceeds bound"):
        await run_workflow(spec, _registry(calls), {"documents": docs}, ToolContext(job_id="j6"))
    assert calls == []


@pytest.mark.asyncio
async def test_for_each_skip_item_marks_incomplete_and_blocks_eligibility():
    calls: list[str] = []
    spec_dict = _base_spec(on_error="skip_item")
    spec_dict["outputs"] = "${process_docs.output}"
    spec = CanonicalWorkflowSpec.model_validate(spec_dict)
    out = await run_workflow(
        spec,
        _registry(calls, fail_id="d2"),
        {"documents": [{"document_id": "d1", "text": "OK"}, {"document_id": "d2", "text": "Fail"}]},
        ToolContext(job_id="j7"),
    )
    assert out["partial"] is True
    assert out["complete"] is False
    assert out["eligibility_blocked"] is True
    assert len(out["failed_items"]) == 1
    assert out["failed_items"][0]["index"] == 1
