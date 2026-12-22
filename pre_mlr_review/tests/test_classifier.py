"""Tests for document-level classification (group -> verbatim texts)."""

from __future__ import annotations

import json

from mlr_backend.classification.classifier import (
    _build_classification_prompt,
    classify_blocks,
)
from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import MaterialType
from mlr_backend.ingestion.pdf_extractor import ContentBlock


def test_classification_prompt_captures_low_salience_groups() -> None:
    """The single classification pass must reliably capture the easily-missed
    groups (disclaimer, trademark, citations, footers), not just salient claims.
    """
    system, user = _build_classification_prompt("doc content")
    # Precision-first framing: classify by function, don't force-map everything.
    assert "Be PRECISE, not exhaustive" in system
    assert "Not every sentence needs a group" in user
    # Trademark: every brand occurrence (marked and unmarked).
    assert "EVERY occurrence of a brand name" in user
    # Disclaimer: PI/ISI references and footer fine print captured.
    assert "PI/ISI references" in user
    assert "Footer fine print counts" in user
    # Cross-tagging and the closing re-scan of easily-missed groups.
    assert "Cross-tag" in user
    assert "easily-missed groups" in user
    # Group-centric schema with cross-tagging.
    assert '"efficacy_claim":[' in user
    assert '"dosing_administration":[' in user
    # Multi-label strategy + overlap disambiguation are present.
    assert "Multi-label Strategy" in user
    assert "Resolve common overlaps" in user
    # Strict grouping: section headings / nav labels are structure, not claims.
    assert "document STRUCTURE, not claims" in user
    assert "headline_key_message is ONLY for" in user


class RecordingLLM:
    """Fake LLMClient that returns a canned response and counts calls."""

    def __init__(self, response: str) -> None:
        self.response = response
        self.calls = 0

    async def complete(
        self, system: str, user: str, *, json_mode: bool = False,
        temperature: float = 0.0, seed: int | None = None,
    ) -> str:
        self.calls += 1
        self.last_seed = seed
        return self.response


def _blocks(n: int, size: int = 6) -> list[ContentBlock]:
    return [ContentBlock(id=f"b{i}", text=("x" * size), page=1) for i in range(n)]


async def test_classify_parses_material_type_and_groups() -> None:
    llm = RecordingLLM(
        json.dumps(
            {
                "material_type": "patient_leaflet",
                "groups": {
                    "efficacy_claim": ["Reduces HbA1c by 1.2% at 24 weeks"],
                    "dosing_administration": ["Take 5 mg once daily"],
                },
            }
        )
    )

    result = await classify_blocks(_blocks(2), llm)

    assert result.material_type == MaterialType.PATIENT_LEAFLET
    assert result.groups[Group.EFFICACY_CLAIM] == ["Reduces HbA1c by 1.2% at 24 weeks"]
    assert result.groups[Group.DOSING_ADMINISTRATION] == ["Take 5 mg once daily"]


async def test_classify_parses_sentence_centric_items() -> None:
    # The sentence-centric schema: each item carries text + its group(s); a
    # multi-group item lands in every group it lists (no duplication across runs).
    llm = RecordingLLM(
        json.dumps(
            {
                "material_type": "detail_aid",
                "items": [
                    {
                        "text": "30.8% relative reduction vs comparator (p<0.001)",
                        "groups": ["comparative_claim", "efficacy_claim", "statistical_data"],
                    },
                    {"text": "Please see the full Prescribing Information.", "groups": ["disclaimer"]},
                ],
            }
        )
    )

    result = await classify_blocks(_blocks(2), llm)

    assert result.material_type == MaterialType.DETAIL_AID
    claim = "30.8% relative reduction vs comparator (p<0.001)"
    assert result.groups[Group.EFFICACY_CLAIM] == [claim]
    assert result.groups[Group.COMPARATIVE_CLAIM] == [claim]
    assert result.groups[Group.STATISTICAL_DATA] == [claim]
    assert result.groups[Group.DISCLAIMER] == ["Please see the full Prescribing Information."]


async def test_classification_seed_is_forwarded_to_llm() -> None:
    llm = RecordingLLM(json.dumps({"material_type": "webpage", "groups": {}}))
    await classify_blocks(_blocks(1), llm, seed=42)
    assert llm.last_seed == 42


async def test_empty_blocks_make_no_llm_call() -> None:
    llm = RecordingLLM("{}")
    result = await classify_blocks([], llm)
    assert result.groups == {}
    assert result.material_type is None
    assert llm.calls == 0


async def test_malformed_json_yields_empty_groups() -> None:
    result = await classify_blocks(_blocks(1), RecordingLLM("not json"))
    assert result.groups == {}
    assert result.material_type is None


async def test_unknown_group_keys_are_dropped() -> None:
    llm = RecordingLLM(
        json.dumps({"groups": {"not_a_group": ["x"], "disclaimer": ["See PI"]}})
    )
    result = await classify_blocks(_blocks(1), llm)
    assert result.groups == {Group.DISCLAIMER: ["See PI"]}


async def test_unknown_material_type_is_none() -> None:
    llm = RecordingLLM(json.dumps({"material_type": "brochure", "groups": {}}))
    result = await classify_blocks(_blocks(1), llm)
    assert result.material_type is None


async def test_large_input_is_chunked_and_groups_merged() -> None:
    # Two ~10k-char blocks exceed the per-call char budget -> two calls.
    big = _blocks(2, size=10000)
    llm = RecordingLLM(
        json.dumps({"material_type": "webpage", "groups": {"disclaimer": ["See PI"]}})
    )

    result = await classify_blocks(big, llm)

    assert llm.calls == 2
    assert result.material_type == MaterialType.WEBPAGE
    # merged + de-duplicated across chunks
    assert result.groups == {Group.DISCLAIMER: ["See PI"]}
