"""The 484-item checklist registry and the planned (registry-driven) agents."""

from __future__ import annotations

import asyncio
import json
import re
from types import SimpleNamespace

from mlr_backend.agents.checklist_registry import load_registry
from mlr_backend.agents.context import ReviewContext
from mlr_backend.agents.planned_agents import make_planned_agent
from mlr_backend.agents.registry import get_agents, load_all_agents
from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import CheckStatus, MaterialType
from mlr_backend.rag.client import EvidenceChunk


def test_registry_holds_the_full_checklist() -> None:
    reg = load_registry()
    assert len(reg.items) == 484 and len(reg.agents) == 57
    assert len({i.item_number for i in reg.items}) == 484
    assert {a.kind for a in reg.agents.values()} == {"grounded", "rule"}


def test_item_applicability_follows_material_type() -> None:
    reg = load_registry()
    patient_only = next(i for i in reg.items if i.applicable_material == "Patient Materials")
    assert patient_only.applies_to(MaterialType.PATIENT_LEAFLET)
    assert not patient_only.applies_to(MaterialType.DETAIL_AID)
    everything = next(i for i in reg.items if i.applicable_material == "All Materials")
    assert all(everything.applies_to(m) for m in MaterialType)


def _catalogue_numbers(agent) -> list[int]:
    return [int(c[0]) for c in getattr(agent, "_checklist_catalogue", []) or []]


def test_exactly_57_agents_together_owning_all_484_items() -> None:
    load_all_agents()
    agents = get_agents()
    reg = load_registry()
    assert len(agents) == 57 and len({a.id for a in agents}) == 57
    for a in agents:
        assert _catalogue_numbers(a) == [i.item_number for i in reg.items_for(a.checklist_id)]
    owned = [n for a in agents for n in _catalogue_numbers(a)]
    assert sorted(owned) == sorted(i.item_number for i in reg.items)   # each item exactly once


def _ctx(material=MaterialType.DETAIL_AID):
    return ReviewContext(material, "doc.pdf", {
        Group.EFFICACY_CLAIM: ["NEUROVIA cut relapses by 30.8% vs comparator (p<0.001)."],
        Group.DISCLAIMER: ["See full Prescribing Information."],
    })


class _LLM:
    def __init__(self, response: str) -> None:
        self.response, self.prompts = response, []

    async def complete(self, system, user, json_mode=False, **_):
        self.prompts.append(user)
        return self.response


def _items(*numbers):
    reg = load_registry()
    return [i for i in reg.items if i.item_number in numbers]


def test_planned_rule_agent_judges_only_applicable_items_per_item() -> None:
    reg = load_registry()
    rule_agent = next(a for a in reg.agents.values() if a.kind == "rule")
    all_mat = next(i for i in reg.items if i.agent_id == rule_agent.agent_id and i.applicable_material == "All Materials")
    patient = next(i for i in reg.items if i.applicable_material == "Patient Materials")
    cls = make_planned_agent(rule_agent, [all_mat, patient])
    llm = _LLM(json.dumps({"findings": [{
        "item_key": f"item_{all_mat.item_number}", "promotional_text": "See full Prescribing Information.",
        "verdict": "supported", "severity": "low", "rationale": "Requirement met.", "confidence": 0.9}]}))
    result = asyncio.run(cls().run(_ctx(), SimpleNamespace(check_llm=llm, llm=llm)))

    assert f"item_{all_mat.item_number}" in llm.prompts[0]
    assert f"item_{patient.item_number}" not in llm.prompts[0]   # patient-only item filtered out
    (row,) = result.checklist_results
    assert row.checklist_id == all_mat.item_number and row.status == "PASS"


def test_planned_agent_is_not_applicable_when_no_item_fits_the_material() -> None:
    reg = load_registry()
    patient = next(i for i in reg.items if i.applicable_material == "Patient Materials")
    cls = make_planned_agent(reg.agents[patient.agent_id], [patient])
    llm = _LLM("{}")
    result = asyncio.run(cls().run(_ctx(MaterialType.DETAIL_AID), SimpleNamespace(check_llm=llm, llm=llm)))
    assert result.status is CheckStatus.NOT_APPLICABLE and not llm.prompts


class _Rag:
    def __init__(self, chunk) -> None:
        self.chunk = chunk

    async def retrieve(self, query, source_doc, *, top_k=None):
        return [self.chunk]


def test_planned_grounded_agent_gives_per_item_verdict_with_verified_source() -> None:
    reg = load_registry()
    grounded = next(a for a in reg.agents.values() if a.kind == "grounded" and "label" in a.source_docs)
    item = next(i for i in reg.items if i.agent_id == grounded.agent_id and i.applies_to(MaterialType.DETAIL_AID))
    passage = EvidenceChunk(text="ARR 30.8% relative reduction vs comparator (p<0.001).",
                            doc_name="SRC_NEUROVIA_03_ApprovedLabel.pdf", page=5, score=8.0,
                            section_name="14. CLINICAL STUDIES")
    llm = _LLM(json.dumps({"findings": [{
        "item_key": f"item_{item.item_number}",
        "promotional_text": "NEUROVIA cut relapses by 30.8% vs comparator (p<0.001).",
        "verdict": "supported", "severity": "high", "rationale": "Matches the label.",
        "evidence_quotes": ["30.8% relative reduction vs comparator"], "confidence": 0.95}]}))
    svc = SimpleNamespace(check_llm=llm, llm=llm, rag=_Rag(passage),
                          settings=SimpleNamespace(rag_top_k=5))
    result = asyncio.run(make_planned_agent(grounded, [item])().run(_ctx(), svc))

    assert f"item_{item.item_number}" in llm.prompts[0]
    (row,) = result.checklist_results
    assert row.checklist_id == item.item_number and row.status == "PASS"
    assert row.supporting_evidence == ["30.8% relative reduction vs comparator"]
    (ev,) = [e for e in result.evidence if e.verified]
    assert ev.source_doc == "SRC_NEUROVIA_03_ApprovedLabel.pdf" and ev.page == 5


def test_grounded_agent_with_no_applicable_items_is_not_applicable_not_review() -> None:
    reg = load_registry()
    grounded = next(a for a in reg.agents.values() if a.kind == "grounded" and "label" in a.source_docs)
    item = next(i for i in reg.items if i.agent_id == grounded.agent_id and i.applies_to(MaterialType.DETAIL_AID))
    passage = EvidenceChunk(text="x", doc_name="label.pdf", page=1, score=1.0)

    def run(response):
        llm = _LLM(response)
        svc = SimpleNamespace(check_llm=llm, llm=llm, rag=_Rag(passage), settings=SimpleNamespace(rag_top_k=5))
        return asyncio.run(make_planned_agent(grounded, [item])().run(_ctx(), svc))

    assert run('{"findings": []}').status is CheckStatus.NOT_APPLICABLE
    assert run("not json at all").status is CheckStatus.NEEDS_REVIEW


def test_large_rule_group_is_batched_inside_one_agent() -> None:
    reg = load_registry()
    big = max((a for a in reg.agents.values() if a.kind == "rule"),
              key=lambda a: sum(i.applies_to(MaterialType.DETAIL_AID) for i in reg.items_for(a.agent_id)))
    applicable = [i for i in reg.items_for(big.agent_id) if i.applies_to(MaterialType.DETAIL_AID)]
    assert len(applicable) > 15
    llm = _LLM('{"findings": []}')
    asyncio.run(make_planned_agent(big, reg.items_for(big.agent_id))().run(_ctx(), SimpleNamespace(check_llm=llm, llm=llm)))
    assert len(llm.prompts) == -(-len(applicable) // 15)                  # ceil(n / 15) calls
    asked = [k for prompt in llm.prompts for k in re.findall(r"- (item_\d+):", prompt)]
    assert sorted(asked) == sorted(f"item_{i.item_number}" for i in applicable)
    assert all(len(re.findall(r"- item_\d+:", prompt)) <= 15 for prompt in llm.prompts)


def test_trademark_marking_is_checked_deterministically() -> None:
    reg = load_registry()
    ip = reg.agents["LEG-R-IP-RIGHTS"]
    ctx = ReviewContext(MaterialType.DETAIL_AID, "doc.pdf", {
        Group.TRADEMARK_BRAND: ["NEUROVIA reduces relapses", "NEUROVIA® is approved"]})
    llm = _LLM('{"findings": []}')
    result = asyncio.run(make_planned_agent(ip, reg.items_for(ip.agent_id))().run(ctx, SimpleNamespace(check_llm=llm, llm=llm)))
    row = next(r for r in result.checklist_results if r.checklist_id == 126)
    assert row.status == "FAIL"
    assert row.reviewed_content == ["NEUROVIA reduces relapses", "NEUROVIA® is approved"]


def test_clinical_format_regex_rules_feed_the_owning_planned_agent() -> None:
    reg = load_registry()
    owner = reg.agents[next(i.agent_id for i in reg.items if i.item_number == 14)]
    ctx = ReviewContext(MaterialType.DETAIL_AID, "doc.pdf", {
        Group.EFFICACY_CLAIM: ["72% of patients responded to NEUROVIA."]})
    llm = _LLM('{"findings": []}')
    result = asyncio.run(make_planned_agent(owner, reg.items_for(owner.agent_id))().run(ctx, SimpleNamespace(check_llm=llm, llm=llm)))
    row = next(r for r in result.checklist_results if r.checklist_id == 14)
    assert row.status == "FAIL" and "timeframe" in row.reason.lower()


def test_every_applicable_item_gets_a_row_and_grounded_agents_run_regex_rules() -> None:
    reg = load_registry()
    owner = reg.agents[next(i.agent_id for i in reg.items if i.item_number == 88)]
    assert owner.kind == "grounded"
    items = [i for i in reg.items_for(owner.agent_id) if i.applies_to(MaterialType.DETAIL_AID)]
    na_item = next(i for i in items if i.item_number != 88)
    llm = _LLM(json.dumps({"findings": [{
        "item_key": f"item_{na_item.item_number}", "promotional_text": "(not applicable)",
        "verdict": "supported", "severity": "low", "rationale": "No graphs in material.",
        "confidence": 0.9}]}))
    passage = EvidenceChunk(text="x", doc_name="label.pdf", page=1, score=1.0)
    svc = SimpleNamespace(check_llm=llm, llm=llm, rag=_Rag(passage), settings=SimpleNamespace(rag_top_k=5))
    ctx = ReviewContext(MaterialType.DETAIL_AID, "doc.pdf", {
        Group.SAFETY_INFORMATION: ["Safety in pregnancy has not been established."]})
    result = asyncio.run(make_planned_agent(owner, reg.items_for(owner.agent_id))().run(ctx, svc))

    rows = {r.checklist_id: r for r in result.checklist_results}
    assert set(rows) == {i.item_number for i in items}                     # nothing silently dropped
    assert rows[88].status == "FAIL"                                       # regex rule, grounded owner
    assert rows[na_item.item_number].status == "NOT_APPLICABLE"
    assert all(r.status == "NEEDS_REVIEW" for n, r in rows.items() if n not in (88, na_item.item_number))
