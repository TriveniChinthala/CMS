"""Unit tests for `output_formatter@1.0.0`."""

from __future__ import annotations

import pytest

from agent_studio.core.exceptions import ToolInputError
from agent_studio.tools.catalog.output_formatter.tool import OutputFormatterTool
from agent_studio.tools.context import ToolContext


def _ctx() -> ToolContext:
    return ToolContext(job_id="job-fmt-1", tenant_id=1, step_id="format")


def _base_claim():
    return {
        "claim_id": "c1",
        "claim_text": "Novara reduced symptoms by 42% in adults.",
        "claim_type": "efficacy",
        "page_number": 1,
        "source_block_ids": ["p1_b2"],
        "source_quote": "Novara reduced symptoms by 42% in adults.",
        "source_kind": "verbatim",
        "paired_claim_ids": [202],
        "text_variations": ["Novara cut symptom score by 42%."],
    }


async def test_valid_formatting_all_gates_passed():
    tool = OutputFormatterTool()
    out = await tool.invoke(
        {},
        {
            "document_id": "doc-1",
            "brand_id": 10,
            "molecule_id": 20,
            "indication_id": 30,
            "claims": [_base_claim()],
            "evidence_results": [
                {
                    "claim_id": "c1",
                    "support_status": "supported",
                    "grade": None,
                    "grade_status": "unresolved",
                    "evidence": [{"pi_section_id": 55, "page_number": 2, "quote": "42%"}],
                }
            ],
            "duplicate_results": [{"claim_id": "c1", "status": "none"}],
            "coverage_result": {
                "complete": True,
                "unprocessed_pages": [],
                "missing_sections": [],
                "truncated": False,
            },
            "safety_result": {"safe": True, "assessment": "safe", "flags": []},
            "approval_result": {
                "status": "decided",
                "outcome": "approved",
                "approved": True,
                "decided_by": 7,
            },
        },
        _ctx(),
    )
    assert out.import_executed is False
    assert out.status == "draft_payload_only"
    assert out.overall_eligibility == "eligible"
    assert out.eligible_count == 1
    draft = out.drafts[0].draft
    assert draft.claimText == "Novara reduced symptoms by 42% in adults."
    assert draft.brandId == 10
    assert draft.piLinks[0].pi_section_id == 55
    assert draft.pairedClaimIds == [202]
    assert draft.textVariations == ["Novara cut symptom score by 42%."]


async def test_blocked_on_flagged_incomplete_coverage_rejected_approval_and_missing_evidence():
    tool = OutputFormatterTool()

    # Flagged claim + incomplete coverage + rejected approval + missing evidence
    out = await tool.invoke(
        {},
        {
            "document_id": "doc-2",
            "brand_id": 10,
            "claims": [_base_claim()],
            "flagged_claims": [{"claim_id": "c1", "reason_codes": ["quantity_or_unit_mismatch"]}],
            "coverage_result": {
                "complete": False,
                "unprocessed_pages": [2],
                "missing_sections": [],
                "truncated": False,
            },
            "safety_result": {"safe": True, "assessment": "safe", "flags": []},
            "approval_result": {
                "status": "decided",
                "outcome": "rejected",
                "approved": False,
                "decided_by": 7,
            },
        },
        _ctx(),
    )
    assert out.overall_eligibility == "blocked"
    assert out.blocked_count == 1
    reasons = set(out.drafts[0].blocking_reasons)
    assert {
        "source_verification_flagged",
        "incomplete_coverage",
        "approval_rejected",
        "missing_evidence_assessment",
    }.issubset(reasons)


async def test_pending_when_approval_not_yet_decided():
    tool = OutputFormatterTool()
    out = await tool.invoke(
        {},
        {
            "document_id": "doc-3",
            "brand_id": 10,
            "claims": [_base_claim()],
            "evidence_results": [
                {
                    "claim_id": "c1",
                    "support_status": "supported",
                    "evidence": [{"pi_section_id": 55}],
                }
            ],
            "coverage_result": {"complete": True},
            "safety_result": {"safe": True, "assessment": "safe", "flags": []},
            "approval_result": None,
        },
        _ctx(),
    )
    assert out.overall_eligibility == "pending"
    assert out.pending_count == 1
    assert "human_approval_pending" in out.drafts[0].pending_reasons


async def test_validation_rejects_missing_fields_bad_ids_and_unsupported_claim_type():
    tool = OutputFormatterTool()
    with pytest.raises(ToolInputError):
        await tool.invoke({}, {"claims": []}, _ctx())

    bad_id = _base_claim()
    bad_id["brand_id"] = 0
    with pytest.raises(ToolInputError):
        await tool.invoke({}, {"claims": [bad_id]}, _ctx())

    bad_type = _base_claim()
    bad_type["claim_type"] = "marketing_tagline"
    with pytest.raises(ToolInputError):
        await tool.invoke({}, {"claims": [bad_type]}, _ctx())

    too_many_vars = _base_claim()
    too_many_vars["text_variations"] = [f"v{i}" for i in range(10)]
    with pytest.raises(ToolInputError):
        await tool.invoke({}, {"claims": [too_many_vars]}, _ctx())
