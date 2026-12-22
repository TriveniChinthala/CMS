"""Standalone tests for `source_verifier` preserving CMS harvest-evidence.ts rules."""

from __future__ import annotations

import json
from pathlib import Path

from agent_studio.contracts.document import Block, BlockType, NormalizedDocument, Page
from agent_studio.tools.catalog.source_verifier.tool import (
    SourceVerifierTool,
    exact_excerpt,
    has_threshold_polarity_mismatch,
    supplies_quantities,
)
from agent_studio.tools.context import ToolContext

FIXTURES = Path(__file__).parent / "fixtures" / "source_verifier"


def _ctx() -> ToolContext:
    return ToolContext(job_id="j1", tenant_id=1, step_id="verify")


def _doc(blocks: list[Block], doc_id: str = "doc-v", page_count: int = 1) -> dict:
    pages_map: dict[int, list[Block]] = {}
    for b in blocks:
        pages_map.setdefault(b.page_number, []).append(b)
    pages = [Page(page_number=p, blocks=blks) for p, blks in sorted(pages_map.items())]
    return NormalizedDocument(
        document_id=doc_id,
        page_count=len(pages) if page_count == 1 else page_count,
        pages=pages,
        reading_order=[b.block_id for b in blocks],
    ).model_dump()


def _claim(
    cid: str,
    text: str,
    quote: str,
    *,
    page: int = 1,
    block_ids: list[str] | None = None,
    kind: str = "verbatim",
) -> dict:
    return {
        "claim_id": cid,
        "claim_text": text,
        "claim_type": "efficacy",
        "source_kind": kind,
        "source_quote": quote,
        "page_number": page,
        "source_block_ids": ["p1_b1"] if block_ids is None else block_ids,
    }


async def test_fixture_and_exact_quotation():
    sample = json.loads((FIXTURES / "sample_input.json").read_text(encoding="utf-8"))
    expected = json.loads((FIXTURES / "expected_output.json").read_text(encoding="utf-8"))
    out = await SourceVerifierTool().invoke(sample["config"], sample["data"], _ctx())
    assert out.verified_count == expected["verified_count"]
    assert out.flagged_count == expected["flagged_count"]
    assert out.unverifiable_count == expected["unverifiable_count"]


def test_cms_quantity_and_excerpt_parity():
    assert supplies_quantities("The change was 84.", "The change was −84.") is False
    assert supplies_quantities("The rate was 84.", "The rate was 84%.") is False
    assert supplies_quantities("Storage is 2°C to 8°C.", "Store at 2–8°C.") is True
    assert supplies_quantities("Store at 4°C.", "Store at 8°C. The period is 4 years.") is False
    assert (
        supplies_quantities("The comparison gave p=0.05.", "The comparison gave p<0.05.") is False
    )
    assert (
        supplies_quantities("The comparison gave p<0.05.", "The comparison gave p < 0.05.") is True
    )
    assert supplies_quantities("Response rate was 34/36.", "34 / 36 responder rate") is True
    assert supplies_quantities("Response rate was 33/36.", "34 / 36 responder rate") is False
    assert (
        has_threshold_polarity_mismatch(
            "Reduce dose if wheal < 8 cm", "Reduce dose if wheal > 8 cm"
        )
        is True
    )
    assert exact_excerpt("lifetime time", "time") == "time"


async def test_altered_number_percentage_unit_polarity_comparator_qualifier():
    source_text = (
        "Novara reduced symptom score by 42% at a dose of 10 mg in adults >= 18 "
        "years versus placebo (p < 0.05). Patients were observed for 30 minutes."
    )
    doc = _doc([Block(block_id="p1_b1", type=BlockType.PARAGRAPH, text=source_text, page_number=1)])
    claims = [
        _claim(
            "c_num",
            (
                "Novara reduced symptom score by 45% at a dose of 10 mg in adults >= 18 "
                "years versus placebo (p < 0.05)."
            ),
            source_text,
        ),
        _claim(
            "c_pct",
            (
                "Novara reduced symptom score by 42 at a dose of 10 mg in adults >= 18 "
                "years versus placebo (p < 0.05)."
            ),
            source_text,
        ),
        _claim(
            "c_unit",
            (
                "Novara reduced symptom score by 42% at a dose of 10 ug in adults >= 18 "
                "years versus placebo (p < 0.05)."
            ),
            source_text,
        ),
        _claim(
            "c_pol",
            (
                "Novara did not reduce symptom score by 42% at a dose of 10 mg in adults "
                ">= 18 years versus placebo (p < 0.05)."
            ),
            source_text,
        ),
        _claim(
            "c_cmp",
            (
                "Novara reduced symptom score by 42% at a dose of 10 mg in adults < 18 "
                "years versus placebo (p < 0.05)."
            ),
            source_text,
        ),
        _claim(
            "c_qual",
            "Novara reduced symptom score by 42% at a dose of 10 mg (p < 0.05).",
            source_text,
        ),
    ]
    out = await SourceVerifierTool().invoke({}, {"document": doc, "claims": claims}, _ctx())
    assert out.verified_count == 0
    assert out.flagged_count == 6
    by_id = {f.claim_id: f.reason_codes for f in out.flagged}
    assert "quantity_or_unit_mismatch" in by_id["c_num"]
    assert "quantity_or_unit_mismatch" in by_id["c_pct"]
    assert "quantity_or_unit_mismatch" in by_id["c_unit"]
    assert "polarity_mismatch" in by_id["c_pol"]
    assert "threshold_polarity_mismatch" in by_id["c_cmp"]
    assert "missing_qualifier" in by_id["c_qual"]


async def test_incorrect_source_page_and_unsupported_quote():
    doc = _doc(
        [
            Block(
                block_id="p1_b1",
                type=BlockType.PARAGRAPH,
                text="Novara is well tolerated.",
                page_number=1,
            )
        ]
    )
    claims = [
        _claim(
            "c_page",
            "Novara is well tolerated.",
            "Novara is well tolerated.",
            page=3,
            block_ids=["p1_b1"],
        ),
        _claim(
            "c_quote",
            "Novara cures everything.",
            "Novara cures everything.",
            page=1,
            block_ids=["p1_b1"],
        ),
    ]
    out = await SourceVerifierTool().invoke({}, {"document": doc, "claims": claims}, _ctx())
    assert out.flagged_count == 2
    by_id = {f.claim_id: f.reason_codes for f in out.flagged}
    assert "source_page_mismatch" in by_id["c_page"]
    assert "quote_not_found_in_source" in by_id["c_quote"]


async def test_table_derived_claim_and_arm_swap_rejection():
    table_block = Block(
        block_id="p1_t1",
        type=BlockType.TABLE,
        text="Outcome\tNovara\tPlacebo\nResponse\t42%\t25%",
        page_number=1,
        table_rows=[["Outcome", "Novara", "Placebo"], ["Response", "42%", "25%"]],
    )
    doc = _doc([table_block])
    valid_claim = _claim(
        "c_tbl_ok",
        "The response rate was 42% for Novara and 25% for placebo.",
        "Response\t42%\t25%",
        block_ids=["p1_t1"],
        kind="table_reconstruction",
    )
    swapped_claim = _claim(
        "c_tbl_swap",
        "The response rate was 25% for Novara and 42% for placebo.",
        "Response\t42%\t25%",
        block_ids=["p1_t1"],
        kind="table_reconstruction",
    )
    out = await SourceVerifierTool().invoke(
        {}, {"document": doc, "claims": [valid_claim, swapped_claim]}, _ctx()
    )
    assert out.verified_count == 1
    assert out.verified[0].claim_id == "c_tbl_ok"
    assert out.flagged_count == 1
    assert "table_coordinate_mismatch" in out.flagged[0].reason_codes


async def test_missing_source_content():
    empty_doc = NormalizedDocument(
        document_id="empty", page_count=0, pages=[], reading_order=[]
    ).model_dump()
    claim = _claim("c_missing", "Novara works.", "Novara works.", block_ids=["p1_b1"])
    out = await SourceVerifierTool().invoke({}, {"document": empty_doc, "claims": [claim]}, _ctx())
    assert out.unverifiable_count == 1
    assert out.flagged_count == 1
    assert out.flagged[0].verification_status == "unverifiable"
    assert "missing_source_content" in out.flagged[0].reason_codes


async def test_optional_llm_semantic_check_flags_altered_meaning():
    from agent_studio.ports.llm import LLMResponse

    class _SemanticLLM:
        async def generate(self, request):
            return LLMResponse(
                text="{}",
                parsed={
                    "semantic_match": False,
                    "reason": "Claim dropped 'may' hedging qualifier.",
                },
            )

    doc = _doc(
        [
            Block(
                block_id="p1_b1",
                type=BlockType.PARAGRAPH,
                text="Novara may reduce symptoms in adults.",
                page_number=1,
            )
        ]
    )
    claim = _claim(
        "c_sem", "Novara reduces symptoms in adults.", "Novara may reduce symptoms in adults."
    )
    ctx = ToolContext(job_id="j1", tenant_id=1, step_id="verify", llm=_SemanticLLM())
    out = await SourceVerifierTool().invoke(
        {"use_llm_semantic_check": True},
        {"document": doc, "claims": [claim]},
        ctx,
    )
    assert out.verified_count == 0
    assert out.flagged_count == 1
    assert "semantic_meaning_changed" in out.flagged[0].reason_codes


async def test_use_llm_semantic_check_requires_adapter_and_valid_json():
    import pytest

    from agent_studio.core.exceptions import ToolConfigError, ToolOutputError
    from agent_studio.ports.llm import LLMResponse

    doc = _doc(
        [
            Block(
                block_id="p1_b1",
                type=BlockType.PARAGRAPH,
                text="Novara may reduce symptoms in adults.",
                page_number=1,
            )
        ]
    )
    claim = _claim(
        "c_sem_err", "Novara reduces symptoms in adults.", "Novara may reduce symptoms in adults."
    )

    with pytest.raises(ToolConfigError):
        await SourceVerifierTool().invoke(
            {"use_llm_semantic_check": True}, {"document": doc, "claims": [claim]}, _ctx()
        )

    class _BadLLM:
        async def generate(self, request):
            return LLMResponse(text="not json at all")

    ctx_bad = ToolContext(job_id="j1", tenant_id=1, step_id="verify", llm=_BadLLM())
    with pytest.raises(ToolOutputError):
        await SourceVerifierTool().invoke(
            {"use_llm_semantic_check": True}, {"document": doc, "claims": [claim]}, ctx_bad
        )
