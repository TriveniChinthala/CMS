import json
from pathlib import Path
from unittest.mock import Mock

import pytest

from agent_studio.bootstrap import build_registry
from agent_studio.core.exceptions import ToolInputError, ToolOutputError
from agent_studio.ports.llm import LLMPort, LLMResponse
from agent_studio.runtime.executor import execute_tool
from agent_studio.tools.base import ToolContext

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures/evidence_mapping.json"


@pytest.fixture
def sample():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


async def map_evidence(inputs, llm=None, **config):
    return await execute_tool(
        build_registry(),
        "evidence.map",
        "1.0.0",
        inputs,
        ToolContext("test", llm=llm, config=config),
    )


async def test_maps_each_claim_to_grounded_evidence_in_input_order(sample):
    llm = Mock(spec=LLMPort)
    first, second, *remaining = sample["model_responses"]
    llm.generate.side_effect = [
        LLMResponse(text="", parsed=first),
        LLMResponse(text=json.dumps(second)),
        *(LLMResponse(text="", parsed=response) for response in remaining),
    ]

    result = await map_evidence(sample["input"], llm, model_alias="test-evidence", max_tokens=500)

    assert [item.claim_id for item in result.results] == [
        claim["claim_id"] for claim in sample["input"]["claims"]
    ]
    assert [item.support_status for item in result.results] == [
        "supported",
        "partially_supported",
        "conflicting",
        "insufficient_evidence",
        "insufficient_evidence",
    ]
    assert all(item.review_required for item in result.results)
    supported, partial, conflicting, rejected, missing = result.results

    (direct,) = supported.evidence
    single_page = sample["input"]["sections"][0]
    assert direct.section_id == single_page["section_id"]
    assert direct.quote == first["evidence"][0]["quote"]
    assert direct.page_number == single_page["page_start"]
    assert direct.source_block_ids == single_page["source_block_ids"]
    (qualified,) = partial.evidence
    assert qualified.quote == second["evidence"][0]["quote"]
    assert qualified.page_number is None and qualified.source_block_ids == []
    assert partial.qualifier_notes == second["qualifier_notes"]
    assert conflicting.evidence[0].quote == remaining[0]["evidence"][0]["quote"]
    assert rejected.evidence == [direct]
    assert rejected.qualifier_notes != remaining[1]["qualifier_notes"]
    assert missing.evidence == []

    assert llm.generate.await_count == len(sample["input"]["claims"])
    for claim, call in zip(sample["input"]["claims"], llm.generate.await_args_list, strict=True):
        request = call.args[0]
        payload = json.loads(request.untrusted_data)
        assert payload["claim"]["claim_text"] == claim["claim_text"]
        assert payload["sections"] == [
            {key: section[key] for key in ("section_id", "title", "content")}
            for section in sample["input"]["sections"]
            if section["content"].strip()
        ]
        assert claim["claim_text"] not in request.instructions
        assert request.model_alias == "test-evidence" and request.max_tokens == 500
        assert "support_status" in request.output_schema["required"]


@pytest.mark.parametrize("empty", ["claims", "sections"])
async def test_missing_input_text_does_not_call_the_llm(sample, empty):
    sample["input"][empty] = []

    result = await map_evidence(sample["input"])

    assert len(result.results) == len(sample["input"]["claims"])
    assert all(
        item.support_status == "insufficient_evidence" and not item.evidence
        for item in result.results
    )


@pytest.mark.parametrize("collection", ["claims", "sections"])
async def test_rejects_duplicate_ids_before_calling_the_llm(sample, collection):
    sample["input"][collection].append(sample["input"][collection][0])
    llm = Mock(spec=LLMPort)

    with pytest.raises(ToolInputError, match="unique .* IDs"):
        await map_evidence(sample["input"], llm)
    llm.generate.assert_not_awaited()


async def test_uncited_assessment_returns_insufficient_evidence(sample):
    sample["input"]["claims"] = sample["input"]["claims"][:1]
    llm = Mock(spec=LLMPort)
    llm.generate.return_value = LLMResponse(text="", parsed=sample["uncited_response"])
    (result,) = (await map_evidence(sample["input"], llm)).results
    assert result.support_status == "insufficient_evidence"
    assert result.evidence == []


async def test_invalid_model_response_raises_a_tool_output_error(sample):
    llm = Mock(spec=LLMPort)
    llm.generate.return_value = LLMResponse(text="", parsed=sample["invalid_response"])
    with pytest.raises(ToolOutputError, match="Invalid evidence model response"):
        await map_evidence(sample["input"], llm)
