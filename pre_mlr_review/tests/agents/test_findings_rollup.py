"""Check-level rationale and confidence for multi-finding and rule-batch agents."""

from __future__ import annotations

from mlr_backend.agents.base import build_multi_finding_result
from mlr_backend.agents.models import (
    Finding,
    Severity,
    Verdict,
    aggregate_findings_confidence,
    build_findings_rationale,
)
from mlr_backend.agents.rule_batch import RuleBatchAgent
from mlr_backend.agents.base import CheckResult
from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import CheckStatus, MaterialType


def _f(verdict: Verdict, rationale: str, confidence: float = 0.9,
       severity: Severity = Severity.MEDIUM, key: str = "k") -> Finding:
    return Finding(
        item_key=key,
        promotional_text=f"text for {rationale}",
        verdict=verdict,
        severity=severity,
        rationale=rationale,
        suggestion="fix it" if verdict is Verdict.NOT_SUPPORTED else "",
        confidence=confidence,
    )


# --------------------------------------------------------------------------- rationale


def test_needs_review_rationale_shows_counts_and_only_review_reasons() -> None:
    findings = [
        _f(Verdict.SUPPORTED, "Supported."),
        _f(Verdict.SUPPORTED, "Supported."),
        _f(Verdict.SUPPORTED, "Supported."),
        _f(Verdict.CANNOT_VERIFY, "Endpoint timepoint not in the retrieved CSR."),
    ]
    text = build_findings_rationale(findings)
    assert "4 item(s) assessed" in text
    assert "1 need manual review" in text
    assert "3 supported" in text
    assert "Endpoint timepoint not in the retrieved CSR." in text
    # The old bug: a NEEDS_REVIEW check read "Supported. | Supported. | Supported."
    assert "Supported." not in text


def test_fail_rationale_uses_not_supported_reasons_and_counts_critical() -> None:
    findings = [
        _f(Verdict.SUPPORTED, "Matches label."),
        _f(Verdict.CANNOT_VERIFY, "No CSR excerpt."),
        _f(Verdict.NOT_SUPPORTED, "Overstates relapse reduction.", severity=Severity.CRITICAL),
    ]
    text = build_findings_rationale(findings)
    assert "1 not supported (1 critical)" in text
    assert "Overstates relapse reduction." in text
    assert "Matches label." not in text
    assert "No CSR excerpt." not in text


def test_rationale_dedupes_and_caps_reasons() -> None:
    findings = [_f(Verdict.NOT_SUPPORTED, f"Reason {i}.") for i in range(6)]
    findings.append(_f(Verdict.NOT_SUPPORTED, "Reason 0."))
    text = build_findings_rationale(findings, max_reasons=3)
    assert text.count("Reason 0.") == 1
    assert "Reason 2." in text and "Reason 3." not in text


def test_pass_and_empty_rationale() -> None:
    assert build_findings_rationale([_f(Verdict.SUPPORTED, "ok")]) == (
        "1 item(s) assessed: 1 supported."
    )
    assert build_findings_rationale([]) == "No findings to report."


# --------------------------------------------------------------------------- confidence


def test_confidence_averages_only_the_findings_that_drove_the_status() -> None:
    findings = [
        _f(Verdict.SUPPORTED, "a", confidence=0.95),
        _f(Verdict.SUPPORTED, "b", confidence=0.95),
        _f(Verdict.NOT_SUPPORTED, "c", confidence=0.6),
    ]
    # Status is FAIL because of the 0.6 finding - the check is only as sure as that.
    assert aggregate_findings_confidence(findings) == 0.6


def test_confidence_normalizes_percentages_and_ignores_missing() -> None:
    findings = [
        _f(Verdict.SUPPORTED, "a", confidence=90),     # model answered on a 0-100 scale
        _f(Verdict.SUPPORTED, "b", confidence=0.8),
        _f(Verdict.SUPPORTED, "c", confidence=0.0),    # no confidence reported
    ]
    assert round(aggregate_findings_confidence(findings), 4) == 0.85
    assert aggregate_findings_confidence([]) == 0.0


# --------------------------------------------------------------------------- wiring


def test_multi_finding_result_carries_real_rationale_and_confidence() -> None:
    findings = [
        _f(Verdict.SUPPORTED, "Supported.", confidence=0.9),
        _f(Verdict.CANNOT_VERIFY, "Dose interval not in label excerpt.", confidence=0.7),
    ]
    result = build_multi_finding_result(
        agent_id="medical.x", review_area="Medical", sub_category="s", title="t",
        findings=findings, target_groups=[], examined={},
    )
    assert result.status is CheckStatus.NEEDS_REVIEW
    assert result.confidence == 0.7
    assert "Dose interval not in label excerpt." in result.rationale
    assert not result.rationale.startswith("Supported.")


class _Rules(RuleBatchAgent):
    id = "test.rules"
    review_area = "Medical"
    sub_category = "s"
    title = "t"
    applicable_material_types = {MaterialType.DETAIL_AID}
    target_groups = {Group.EFFICACY_CLAIM}
    source_doc_types = set()
    _checklist_catalogue = [(1, "Requirement one", "")]


def test_rule_checklist_reason_excludes_reasons_from_other_verdicts() -> None:
    result = CheckResult(
        check_id="test.rules", review_area="Medical", sub_category="s", title="t",
        status=CheckStatus.NEEDS_REVIEW,
    )
    _Rules()._derive_checklist_results_from_findings(result, [
        _f(Verdict.SUPPORTED, "Font size compliant."),
        _f(Verdict.CANNOT_VERIFY, "Contrast ratio not in style facts."),
    ])
    (item,) = result.checklist_results
    assert item.status == "NEEDS_REVIEW"
    assert item.reason == "Contrast ratio not in style facts."


def test_rule_parse_keeps_model_confidence() -> None:
    raw = (
        '{"findings": [{"item_key": "k", "promotional_text": "x", '
        '"verdict": "supported", "severity": "low", "rationale": "ok", "confidence": 0.8}]}'
    )
    (finding,) = _Rules()._parse_rule_findings(raw)
    assert finding.confidence == 0.8


# --------------------------------------------------------------------------- downgrades


def test_downgraded_multi_finding_reason_leads_with_why_it_needs_review() -> None:
    from mlr_backend.agents.base import parse_findings_from_llm

    raw = (
        '{"findings": [{"item_key": "k", "promotional_text": "ARR cut 50%", '
        '"verdict": "supported", "severity": "high", "rationale": "Supported.", '
        '"evidence_quotes": ["a quote that is not in any chunk"], "confidence": 0.9}]}'
    )
    (finding,) = parse_findings_from_llm(raw, [], "medical.x")
    assert finding.verdict is Verdict.CANNOT_VERIFY
    assert finding.rationale.startswith("Cited evidence could not be verified verbatim")
    assert not finding.rationale.startswith("Supported")


def test_downgraded_assessment_reason_keeps_model_detail_after_the_real_reason() -> None:
    from mlr_backend.agents.base import ContentAssessment, _resolve_assessments

    a = ContentAssessment(content="x", verdict="supported",
                          reason="Matches the label dosing table", quotes=["not in chunks"])
    _resolve_assessments([a], [])
    assert a.verdict == "cannot_verify"
    assert a.reason.startswith("Cited evidence could not be verified verbatim")
    assert "Matches the label dosing table" in a.reason


def test_rationale_does_not_double_terminal_punctuation() -> None:
    text = build_findings_rationale([_f(Verdict.CANNOT_VERIFY, "Needs check [note]")])
    assert "]." not in text and text.endswith("[note]")


# --------------------------------------------------------------------------- per-item why / source / confidence


def _item(content: dict, bucket: str) -> dict:
    (item,) = content[bucket]
    return item


def test_needs_review_item_keeps_confidence_and_unverified_quote() -> None:
    from mlr_backend.agents.base import parse_findings_from_llm
    from mlr_backend.reporting.report import check_content_buckets

    raw = (
        '{"findings": [{"item_key": "k", "promotional_text": "ARR cut 50%", '
        '"verdict": "supported", "severity": "high", "rationale": "Matches CSR", '
        '"evidence_quotes": ["ARR reduced by 50 percent"], "confidence": 0.8}]}'
    )
    findings = parse_findings_from_llm(raw, [], "medical.x")
    assert findings[0].unverified_quotes == ["ARR reduced by 50 percent"]
    result = build_multi_finding_result(
        agent_id="medical.x", review_area="Medical", sub_category="s", title="t",
        findings=findings, target_groups=["efficacy_claim"],
        examined={"efficacy_claim": ["ARR cut 50%"]},
    )
    item = _item(check_content_buckets(result), "needs_review")
    assert item["reason"].startswith("Cited evidence could not be verified")
    assert item["confidence"] == 80.0
    (quote,) = item["evidence"]
    assert quote["snippet"] == "ARR reduced by 50 percent"
    assert quote["verified"] is False  # shown with the "unverified quote" chip


def test_rule_agent_items_carry_reason_confidence_and_rule() -> None:
    import asyncio
    from mlr_backend.agents.context import ReviewContext
    from mlr_backend.reporting.report import check_content_buckets

    class _DetRules(_Rules):
        id = "test.det_rules"
        _checklist_catalogue = [(14, "State a timeframe for every rate claim.", "")]
        _checklist_item_key_mapping = {14: ["timeframe"]}

        def _apply_deterministic_rules(self, ctx, texts_by_group):
            return [
                Finding(item_key="timeframe", promotional_text="72% responded",
                        verdict=Verdict.NOT_SUPPORTED, severity=Severity.HIGH,
                        rationale="Rate claim has no timeframe.", suggestion="Add 'at week 12'."),
                Finding(item_key="timeframe", promotional_text="Responses at week 12",
                        verdict=Verdict.SUPPORTED, severity=Severity.LOW,
                        rationale="Timeframe stated.", suggestion=""),
            ]

        async def _apply_llm_rules(self, ctx, texts_by_group, svc):
            return []

    ctx = ReviewContext(MaterialType.DETAIL_AID, "doc.pdf",
                        {Group.EFFICACY_CLAIM: ["72% responded", "Responses at week 12"]})
    result = asyncio.run(_DetRules().run(ctx, svc=None))
    content = check_content_buckets(result)
    flagged = _item(content, "flagged")
    passed = _item(content, "passed")
    assert flagged["issue"] == "Rate claim has no timeframe."
    assert passed["reason"] == "Timeframe stated."
    # Deterministic rules are certain; confidence is reported on the 0-100 item scale.
    assert flagged["confidence"] == 100.0 and passed["confidence"] == 100.0
    assert flagged["rule"] == "#14 State a timeframe for every rate claim."
    assert passed["rule"] == "#14 State a timeframe for every rate claim."


def test_status_only_items_fall_back_to_check_why_and_confidence() -> None:
    from mlr_backend.reporting.report import check_content_buckets

    result = CheckResult(
        check_id="legal.disclaimers_present", review_area="Legal", sub_category="s",
        title="t", status=CheckStatus.PASS, confidence=0.93,
        rationale="Required ISI and PI references are present.",
        examined={"disclaimer": ["See full Prescribing Information."]},
    )
    item = _item(check_content_buckets(result), "passed")
    assert item["reason"] == "Required ISI and PI references are present."
    assert item["confidence"] == 93.0


# --------------------------------------------------------------------------- rule keys / unassessed texts / legal settings


class _MappedRules(_Rules):
    id = "test.mapped_rules"
    _checklist_catalogue = [(14, "State a timeframe for every rate claim.", ""),
                            (22, "Show CIs for efficacy percentages.", "")]
    _checklist_item_key_mapping = {14: ["timeframe_specification"], 22: ["statistical_ci"]}


def test_rule_for_falls_back_to_checklist_number_in_item_key() -> None:
    agent = _MappedRules()
    assert agent._rule_for("timeframe_specification") == "#14 State a timeframe for every rate claim."
    assert agent._rule_for("Checklist Item 22") == "#22 Show CIs for efficacy percentages."
    assert agent._rule_for("item_14") == "#14 State a timeframe for every rate claim."
    assert agent._rule_for("something_else") == ""


def test_rule_prompt_lists_the_allowed_item_keys() -> None:
    import asyncio
    from mlr_backend.agents.context import ReviewContext

    seen = {}

    class _LLM:
        async def complete(self, system, user, json_mode=False):
            seen["user"] = user
            return '{"findings": []}'

    class _Svc:
        check_llm = _LLM()
        llm = None

    ctx = ReviewContext(MaterialType.DETAIL_AID, "doc.pdf", {Group.EFFICACY_CLAIM: ["72% responded"]})
    asyncio.run(_MappedRules()._apply_llm_rules(ctx, ctx.texts_by_group(Group.EFFICACY_CLAIM), _Svc()))
    assert "timeframe_specification: #14 State a timeframe for every rate claim." in seen["user"]
    assert "statistical_ci: #22 Show CIs for efficacy percentages." in seen["user"]


def test_rule_check_does_not_list_texts_no_rule_applied_to() -> None:
    import asyncio
    from mlr_backend.agents.context import ReviewContext
    from mlr_backend.reporting.report import check_content_buckets

    class _OneFinding(_MappedRules):
        def _apply_deterministic_rules(self, ctx, texts_by_group):
            return [Finding(item_key="timeframe_specification", promotional_text="72% responded",
                            verdict=Verdict.CANNOT_VERIFY, severity=Severity.MEDIUM,
                            rationale="Timeframe not stated in nearby text.", suggestion="")]

        async def _apply_llm_rules(self, ctx, texts_by_group, svc):
            return []

    ctx = ReviewContext(MaterialType.DETAIL_AID, "doc.pdf",
                        {Group.EFFICACY_CLAIM: ["72% responded", "NEUROVIA is a brand name"]})
    content = check_content_buckets(asyncio.run(_OneFinding().run(ctx, svc=None)))
    review_texts = [i["text"] for i in content["needs_review"]]
    assert review_texts == ["72% responded"]  # the untouched sentence is not a review item


def test_dedup_replication_keeps_all_fields_and_invents_no_verdicts() -> None:
    from mlr_backend.agents.base import ContentAssessment
    from mlr_backend.pipeline import replicate_check_result

    rep = "Dosing: 300 mg IV on Day 1."
    result = CheckResult(
        check_id="medical.rules", review_area="Medical", sub_category="s", title="t",
        status=CheckStatus.FAIL,
        assessments=[ContentAssessment(content=rep, verdict="not_supported", confidence=90.0,
                                       reason="Missing timeframe.", quotes=["q1"], rule="#14 Rule")],
    )
    original = {Group.DOSING_ADMINISTRATION: [rep, "Dosing: 300 mg IV on Day 1 .", "Unrelated sentence."]}
    mapping = {Group.DOSING_ADMINISTRATION: {rep: rep, "Dosing: 300 mg IV on Day 1 .": rep}}
    replicate_check_result(result, original, mapping, threshold=0.95)

    contents = [a.content for a in result.assessments]
    assert "Unrelated sentence." not in contents          # no fabricated verdict
    assert len(result.assessments) == 2
    assert all(a.rule == "#14 Rule" and a.quotes == ["q1"] and a.confidence == 90.0
               for a in result.assessments)


def test_dedup_replication_keeps_every_item_verdict_and_whole_material_ones() -> None:
    from mlr_backend.agents.base import ContentAssessment
    from mlr_backend.pipeline import replicate_check_result

    rep = "Relapses fell by 30.8% (p<0.001)."
    result = CheckResult(
        check_id="medical.plan_x", review_area="Medical", sub_category="s", title="t",
        status=CheckStatus.FAIL,
        assessments=[
            ContentAssessment(content=rep, verdict="not_supported", checklist_id=14),
            ContentAssessment(content=rep, verdict="supported", checklist_id=22),
            ContentAssessment(content="(whole material)", verdict="not_supported", checklist_id=74),
        ],
    )
    replicate_check_result(result, {Group.EFFICACY_CLAIM: [rep]},
                           {Group.EFFICACY_CLAIM: {rep: rep}}, threshold=0.95)

    assert sorted(a.checklist_id for a in result.assessments) == [14, 22, 74]


def test_non_grounded_status_check_cites_its_requirement_as_the_rule() -> None:
    from mlr_backend.agents.base import FlaggedContent
    from mlr_backend.reporting.report import check_content_buckets

    result = CheckResult(
        check_id="legal.trademark_marking", review_area="Legal", sub_category="IP",
        title="All trademarks correctly used and marked", status=CheckStatus.FAIL,
        confidence=1.0, rationale="1 of 1 brand use(s) missing the trademark symbol.",
        flagged_content=[FlaggedContent(text="NEUROVIA reduces relapses", issue="Missing ® on NEUROVIA.")],
        examined={"trademark_brand": ["NEUROVIA reduces relapses"]},
    )
    item = _item(check_content_buckets(result), "flagged")
    assert item["rule"] == "All trademarks correctly used and marked"
    assert item["confidence"] == 100.0


def test_items_without_their_own_confidence_show_labelled_check_confidence() -> None:
    from mlr_backend.agents.base import ContentAssessment
    from mlr_backend.reporting.report import check_content_buckets

    result = CheckResult(
        check_id="legal.trademark_marking", review_area="Legal", sub_category="IP",
        title="All trademarks correctly used and marked", status=CheckStatus.FAIL, confidence=1.0,
        assessments=[ContentAssessment(content="NEUROVIA works", verdict="not_supported",
                                       reason="Missing ® on NEUROVIA.")],
        examined={"trademark_brand": ["NEUROVIA works"]},
    )
    item = _item(check_content_buckets(result), "flagged")
    assert item["confidence"] == 100.0 and item["confidence_scope"] == "check"
    assert item["rule"] == "All trademarks correctly used and marked"


def test_unassessed_text_reason_is_specific_not_the_check_summary() -> None:
    from mlr_backend.agents.base import ContentAssessment
    from mlr_backend.reporting.report import check_content_buckets

    result = CheckResult(
        check_id="medical.x", review_area="Medical", sub_category="s", title="t",
        status=CheckStatus.NEEDS_REVIEW, confidence=0.8,
        rationale="5 item(s) assessed: 4 need manual review, 1 supported.",
        retrieval_query="q",
        assessments=[ContentAssessment(content="ARR fell 50% at week 96", verdict="cannot_verify",
                                       reason="No CSR excerpt.", confidence=70.0)],
        examined={"efficacy_claim": ["ARR fell 50% at week 96", "Visit the HCP portal"]},
    )
    review = {i["text"]: i for i in check_content_buckets(result)["needs_review"]}
    unassessed = review["Visit the HCP portal"]
    assert "item(s) assessed" not in unassessed["reason"]
    assert "did not return a verdict" in unassessed["reason"]
    assert unassessed["confidence_scope"] == "check" and unassessed["confidence"] == 80.0
    assert review["ARR fell 50% at week 96"]["confidence"] == 70.0
    assert "confidence_scope" not in review["ARR fell 50% at week 96"]


# --------------------------------------------------------------------------- source verification


def test_quote_matching_ignores_typography_but_not_wording() -> None:
    from mlr_backend.agents.provenance import match_quote_to_chunk
    from mlr_backend.rag.client import EvidenceChunk

    chunk = EvidenceChunk(text="Most common adverse reactions (\u226510%) \u2013 infusion reactions and \u201cURTI\u201d.",
                          doc_name="SRC_NEUROVIA_03_ApprovedLabel.pdf", page=4, score=1.0)
    assert match_quote_to_chunk('adverse reactions (\u226510%) - infusion reactions and "URTI"', [chunk]) is chunk
    assert match_quote_to_chunk("adverse events (\u226510%) - infusion reactions", [chunk]) is None


class _QuoteRag:
    """Returns the label passage only when searched for the quote itself."""

    def __init__(self, passage, fail: bool = False) -> None:
        self.passage, self.fail, self.queries = passage, fail, []

    async def retrieve(self, query, source_doc, *, top_k=None):
        self.queries.append(query)
        if self.fail:
            raise RuntimeError("rag down")
        return [self.passage] if "30.8%" in query else []


def _grounded_agent():
    from mlr_backend.agents.base import GroundedCheckAgent
    from mlr_backend.core.enums import SourceDoc

    class _Agent(GroundedCheckAgent):
        id = "medical.x"
        review_area = "Medical"
        sub_category = "s"
        title = "t"
        applicable_material_types = {MaterialType.DETAIL_AID}
        target_groups = {Group.EFFICACY_CLAIM}
        source_doc_types = {SourceDoc.LABEL}

    return _Agent()


def test_cited_quote_missed_by_retrieval_is_found_and_verified_with_its_source() -> None:
    import asyncio
    from types import SimpleNamespace
    from mlr_backend.agents.base import parse_findings_from_llm
    from mlr_backend.rag.client import EvidenceChunk

    passage = EvidenceChunk(text="ARR: 30.8% relative reduction vs comparator (p<0.001).",
                            doc_name="SRC_NEUROVIA_03_ApprovedLabel.pdf", page=2, score=9.0,
                            section_name="14. CLINICAL STUDIES")
    unrelated = EvidenceChunk(text="Indicated for RRMS in adults.", doc_name="label.pdf", page=1, score=5.0)
    raw = ('{"findings": [{"item_key": "k", "promotional_text": "30.8% fewer relapses", '
           '"verdict": "supported", "severity": "high", "rationale": "Matches label.", '
           '"evidence_quotes": ["30.8% relative reduction vs comparator"], "confidence": 0.9}]}')
    rag = _QuoteRag(passage)
    svc = SimpleNamespace(rag=rag)

    evidence = asyncio.run(_grounded_agent()._with_quoted_passages(svc, raw, [unrelated]))
    (finding,) = parse_findings_from_llm(raw, evidence, "medical.x")
    assert finding.verdict is Verdict.SUPPORTED          # no longer downgraded
    (citation,) = finding.citations
    assert citation.doc_id == "SRC_NEUROVIA_03_ApprovedLabel.pdf"
    assert citation.section == "14. CLINICAL STUDIES" and citation.page == 2
    assert rag.queries == ["30.8% relative reduction vs comparator"]


def test_quote_lookup_skips_matched_quotes_and_survives_rag_failure() -> None:
    import asyncio
    from types import SimpleNamespace
    from mlr_backend.rag.client import EvidenceChunk

    present = EvidenceChunk(text="Indicated for RRMS in adults.", doc_name="label.pdf", page=1, score=5.0)
    raw = '{"findings": [{"evidence_quotes": ["Indicated for RRMS in adults"]}]}'
    rag = _QuoteRag(present)
    out = asyncio.run(_grounded_agent()._with_quoted_passages(SimpleNamespace(rag=rag), raw, [present]))
    assert out == [present] and rag.queries == []       # already verifiable: no lookup

    raw2 = '{"findings": [{"evidence_quotes": ["30.8% relative reduction"]}]}'
    out2 = asyncio.run(_grounded_agent()._with_quoted_passages(
        SimpleNamespace(rag=_QuoteRag(present, fail=True)), raw2, [present]))
    assert out2 == [present]                              # RAG error: evidence unchanged


# --------------------------------------------------------------------------- style-formatting routing


def test_style_facts_route_the_formatting_agents() -> None:
    from mlr_backend.pipeline import _routing_groups

    groups = {Group.EFFICACY_CLAIM: ["x"]}
    with_facts = _routing_groups(groups, ["heading (Helvetica-Bold 24pt, page 1): \"NEUROVIA\""])
    assert Group.STYLE_FORMATTING in with_facts
    assert Group.STYLE_FORMATTING not in _routing_groups(groups, [])
