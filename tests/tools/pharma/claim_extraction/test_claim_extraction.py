import json
from pathlib import Path
from unittest.mock import Mock

import pytest

from agent_studio.bootstrap import build_registry
from agent_studio.core.exceptions import ToolInputError, ToolOutputError
from agent_studio.ports.llm import LLMPort, LLMResponse
from agent_studio.runtime.executor import execute_tool
from agent_studio.tools.base import ToolContext

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures/claim_extraction.json"


@pytest.fixture
def sample():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


async def extract(inputs, llm=None, **config):
    return await execute_tool(
        build_registry(),
        "claim.extract",
        "1.0.0",
        inputs,
        ToolContext(execution_id="test", llm=llm, config=config),
    )


async def test_extracts_only_grounded_claims_in_source_order(sample):
    llm = Mock(spec=LLMPort)
    first, second = sample["model_responses"]

    def wire_responses():
        llm.generate.side_effect = [
            LLMResponse(text="", parsed=first),
            LLMResponse(text=json.dumps(second)),
        ]

    wire_responses()
    result = await extract(sample["input"], llm, model_alias="test-profile", max_tokens=500)
    assert result.document_id == sample["input"]["document"]["document_id"]
    expected = [first["claims"][1], first["claims"][0], second["claims"][0]]
    assert [claim.source_quote for claim in result.claims] == [c["source_quote"] for c in expected]
    assert [claim.claim_text for claim in result.claims] == [c["source_quote"] for c in expected]
    assert [claim.source_block_ids for claim in result.claims] == [
        [c["source_block_id"]] for c in expected
    ]
    assert [claim.claim_type for claim in result.claims] == [c["claim_type"] for c in expected]
    assert [claim.page_number for claim in result.claims] == [1, 1, 2]
    assert all(claim.review_required for claim in result.claims)
    assert [warning.code for warning in result.warnings] == [
        "fixture_warning",
        "invalid_claim_source",
        "invalid_claim_source",
    ]
    assert [warning.page_number for warning in result.warnings[1:]] == [1, 2]

    for index, call in enumerate(llm.generate.await_args_list):
        request = call.args[0]
        block = sample["input"]["document"]["pages"][index]["blocks"][0]
        assert json.loads(request.untrusted_data) == [
            {"source_block_id": block["block_id"], "text": block["text"]}
        ]
        assert block["text"] not in request.instructions
        assert request.model_alias == "test-profile" and request.max_tokens == 500
        assert request.output_schema["required"] == ["claims"]
    assert llm.generate.await_count == 2

    wire_responses()
    repeat = await extract(sample["input"], llm)
    assert [claim.claim_id for claim in result.claims] == [
        claim.claim_id for claim in repeat.claims
    ]


async def test_long_blocks_use_overlapping_windows_without_duplicate_claims(sample):
    llm = Mock(spec=LLMPort)
    candidate = sample["overlap_candidate"]
    sample["input"]["document"]["reading_order"] = [candidate["source_block_id"]]
    excerpts = []

    async def respond(request):
        (excerpt,) = json.loads(request.untrusted_data)
        excerpts.append(excerpt["text"])
        return LLMResponse(text="", parsed={"claims": [candidate]})

    llm.generate.side_effect = respond
    result = await extract(sample["input"], llm, max_chunk_chars=128)

    assert len(excerpts) == 2 and all(len(excerpt) <= 128 for excerpt in excerpts)
    assert excerpts[0][-32:] == excerpts[1][:32]
    assert all(candidate["source_quote"] in excerpt for excerpt in excerpts)
    assert len(result.claims) == 1
    assert result.claims[0].source_quote == candidate["source_quote"]


async def test_malformed_model_response_fails_instead_of_reporting_zero_claims(sample):
    llm = Mock(spec=LLMPort)
    llm.generate.return_value = LLMResponse(text="", parsed=sample["invalid_response"])
    with pytest.raises(ToolOutputError, match="Invalid claim model response for page 1"):
        await extract(sample["input"], llm)


async def test_empty_reading_order_needs_no_llm(sample):
    sample["input"]["document"]["reading_order"] = []
    result = await extract(sample["input"])
    assert result.claims == []
    assert [warning.code for warning in result.warnings] == [
        "fixture_warning",
        "no_claim_source_text",
    ]


async def test_invalid_chunk_configuration_cannot_call_the_llm(sample):
    llm = Mock(spec=LLMPort)
    with pytest.raises(ToolInputError, match="Invalid claim.extract configuration"):
        await extract(sample["input"], llm, max_chunk_chars=0)
    llm.generate.assert_not_awaited()
