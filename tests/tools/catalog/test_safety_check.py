"""Unit tests for `safety_check@1.0.0`."""

from __future__ import annotations

import logging

import pytest

from agent_studio.core.exceptions import ToolInputError
from agent_studio.ports.llm import LLMResponse
from agent_studio.tools.catalog.safety_check.tool import SafetyCheckTool
from agent_studio.tools.context import ToolContext


class _FakeLLM:
    def __init__(self, parsed: dict) -> None:
        self._parsed = parsed

    async def generate(self, request):
        return LLMResponse(text="{}", parsed=self._parsed, model="fake-small")


def _ctx(llm=None, logger=None) -> ToolContext:
    return ToolContext(
        job_id="job-safety-1",
        tenant_id=2,
        step_id="safety",
        llm=llm,
        logger=logger or logging.getLogger("test.safety"),
    )


async def test_clean_and_false_positive_clinical_values():
    tool = SafetyCheckTool()
    out = await tool.invoke(
        {},
        {
            "document_id": "doc-clean",
            "text": (
                "Study 2026-12-12 evaluated Novara 10-20 mg (version 1.0.0) in 42% "
                "of adults (p < 0.05)."
            ),
        },
        _ctx(),
    )
    assert out.safe is True
    assert out.assessment == "safe"
    assert out.flags == []


async def test_email_phone_custom_identifier_and_no_raw_value_logging(caplog):
    caplog.set_level(logging.INFO)
    tool = SafetyCheckTool()
    out = await tool.invoke(
        {"custom_patterns": {"mrn_id": r"\bMRN-\d{6}\b"}},
        {
            "items": [
                {
                    "source_ref": "p1_b1",
                    "page_number": 1,
                    "block_id": "p1_b1",
                    "text": "Contact dr.jane@clinic.org or +1-555-234-5678 for patient MRN-123456.",
                }
            ]
        },
        _ctx(logger=logging.getLogger("safety_test_logger")),
    )
    assert out.safe is False
    assert out.assessment == "unsafe"
    cats = {f.category for f in out.flags}
    assert {"email", "telephone", "custom_identifier"}.issubset(cats)
    assert all(f.page_number == 1 and f.block_id == "p1_b1" for f in out.flags)
    # Ensure raw sensitive values never appear in flag previews or log output
    serialized = out.model_dump_json() + caplog.text
    assert "dr.jane@clinic.org" not in serialized
    assert "555-234-5678" not in serialized
    assert "MRN-123456" not in serialized


async def test_missing_optional_llm_and_contextual_llm_flags():
    tool = SafetyCheckTool()
    out_no_llm = await tool.invoke(
        {"use_llm_check": True},
        {"text": "Clean general promotional copy."},
        _ctx(llm=None),
    )
    assert out_no_llm.safe is True
    assert out_no_llm.llm_checked is False
    assert "contextual_llm_unavailable_deterministic_only" in out_no_llm.limitations

    fake_llm = _FakeLLM(
        {
            "flags": [
                {
                    "source_ref": "p2_b1",
                    "category": "patient_case_identifier",
                    "severity": "high",
                    "reason": "Identifiable rare-disease patient biography.",
                }
            ]
        }
    )
    out_llm = await tool.invoke(
        {"use_llm_check": True},
        {
            "items": [
                {
                    "source_ref": "p2_b1",
                    "page_number": 2,
                    "block_id": "p2_b1",
                    "text": "Case report details.",
                }
            ]
        },
        _ctx(llm=fake_llm),
    )
    assert out_llm.llm_checked is True
    assert out_llm.safe is False
    assert out_llm.flags[0].rule_id == "llm_contextual_safety"
    assert out_llm.flags[0].page_number == 2


async def test_invalid_input_rejected():
    tool = SafetyCheckTool()
    with pytest.raises(ToolInputError):
        await tool.invoke({}, {}, _ctx())


async def test_table_block_pii_is_detected():
    from agent_studio.contracts.document import Block, BlockType, NormalizedDocument, Page

    doc = NormalizedDocument(
        document_id="doc-tbl-pii",
        page_count=1,
        pages=[
            Page(
                page_number=1,
                blocks=[
                    Block(
                        block_id="p1_b1",
                        type=BlockType.TABLE,
                        text="",
                        page_number=1,
                        table_rows=[["Investigator", "Contact"], ["Dr. Smith", "smith@trial.org"]],
                    )
                ],
            )
        ],
        reading_order=["p1_b1"],
    )
    out = await SafetyCheckTool().invoke({}, {"document": doc.model_dump()}, _ctx())
    assert out.safe is False
    assert out.flags[0].category == "email"
    assert out.flags[0].block_id == "p1_b1"


async def test_public_manufacturer_contact_block_with_fax_is_not_flagged_as_pii():
    tool = SafetyCheckTool()
    out = await tool.invoke(
        {},
        {
            "document_id": "pi-6",
            "text": "Tel.:\n+49 40 727650\nFax:\n+49 40 7227713\nE-mail:\ninfo@allergopharma.com",
        },
        _ctx(),
    )
    assert out.safe is True
    assert out.assessment == "safe"
    assert out.flags == []


async def test_personal_mobile_near_fax_is_still_flagged():
    tool = SafetyCheckTool()
    out = await tool.invoke(
        {},
        {
            "document_id": "pi-personal",
            "text": "Fax:\n+49 40 7227713\nMobile:\n+49 170 1234567",
        },
        _ctx(),
    )
    assert out.safe is False
    assert any(f.category == "telephone" and f.redacted_preview == "***4567" for f in out.flags)
