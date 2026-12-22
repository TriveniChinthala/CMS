import json
from pathlib import Path

import pytest

from agent_studio.bootstrap import build_registry
from agent_studio.runtime.executor import execute_tool
from agent_studio.tools.base import ToolContext

FIXTURE = Path(__file__).resolve().parents[3] / "fixtures/harvest_validation.json"


@pytest.fixture
def sample():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


async def validate(payload):
    return await execute_tool(
        build_registry(), "output.validate", "1.0.0", payload, ToolContext("test")
    )


async def test_valid_harvest_accepts_pi_refs_from_a_separate_document(sample):
    report = await validate(sample["input"])

    assert report.model_dump() == {"passed": True, "issues": []}


@pytest.mark.parametrize(
    ("field", "fixture_key", "expected_code"),
    [
        ("source_quote", "quote_in_another_claim_block", "claim_quote_mismatch"),
        ("source_quote", "empty_quote", "claim_quote_mismatch"),
        ("source_block_ids", "unknown_block_id", "unknown_source_block"),
        ("source_block_ids", "excluded_block_id", "excluded_source_block"),
        ("source_block_ids", "footer_block_id", "excluded_source_block"),
        ("page_number", "wrong_claim_page", "claim_page_mismatch"),
    ],
)
async def test_claim_quote_must_match_cited_blocks_on_the_claim_page(
    sample, field, fixture_key, expected_code
):
    claim = sample["input"]["claims"][0]
    value = sample["invalid"][fixture_key]
    claim[field] = [value] if field == "source_block_ids" else value

    report = await validate(sample["input"])

    assert not report.passed
    assert [(issue.code, issue.ref) for issue in report.issues] == [
        (expected_code, claim["claim_id"])
    ]


@pytest.mark.parametrize(
    ("field", "fixture_key", "expected_code"),
    [
        ("quote", "quote_in_another_pi_section", "evidence_quote_mismatch"),
        ("quote", "empty_quote", "evidence_quote_mismatch"),
        ("section_id", "unknown_section_id", "unknown_evidence_section"),
        ("page_number", "wrong_pi_page", "evidence_page_mismatch"),
        ("source_block_ids", "wrong_pi_block_id", "invalid_evidence_source_block"),
    ],
)
async def test_evidence_quote_and_location_must_match_the_cited_pi_section(
    sample, field, fixture_key, expected_code
):
    assessment = sample["input"]["evidence"]["results"][0]
    value = sample["invalid"][fixture_key]
    assessment["evidence"][0][field] = [value] if field == "source_block_ids" else value

    report = await validate(sample["input"])

    assert not report.passed
    assert [(issue.code, issue.ref) for issue in report.issues] == [
        (expected_code, assessment["claim_id"])
    ]


async def test_detects_orphaned_and_omitted_claim_assessments(sample):
    payload = sample["input"]
    original_claim = payload["claims"][0]["claim_id"]
    unknown_claim = sample["invalid"]["unknown_claim_id"]
    payload["evidence"]["results"][0]["claim_id"] = unknown_claim

    report = await validate(payload)

    assert not report.passed
    assert {(issue.code, issue.ref) for issue in report.issues} == {
        ("unknown_evidence_claim", unknown_claim),
        ("missing_claim_evidence", original_claim),
    }


async def test_detects_duplicate_claim_section_and_assessment_ids(sample):
    payload = sample["input"]
    payload["claims"].append(payload["claims"][0])
    payload["sections"].append(payload["sections"][0])
    payload["evidence"]["results"].append(payload["evidence"]["results"][0])

    report = await validate(payload)

    assert not report.passed
    assert {issue.code for issue in report.issues} == {
        "duplicate_claim_id",
        "duplicate_section_id",
        "duplicate_claim_evidence",
    }


async def test_absent_reference_text_allows_explicit_abstention(sample):
    payload = sample["input"]
    payload["claims"] = payload["claims"][1:]
    payload["sections"] = []
    payload["evidence"]["results"] = payload["evidence"]["results"][1:]

    assert (await validate(payload)).model_dump() == {"passed": True, "issues": []}
