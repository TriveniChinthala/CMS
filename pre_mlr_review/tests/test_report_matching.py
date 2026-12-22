"""Report: a verdict lands on the text it names, and each checklist row shows its own verdicts."""

from __future__ import annotations

from mlr_backend.agents.base import ChecklistResult, CheckResult, ContentAssessment
from mlr_backend.core.enums import CheckStatus
from mlr_backend.reporting.report import _serialize_check, check_content_buckets

SENTENCE = "This corresponds to a 30.8% relative reduction in ARR versus comparator (p<0.001). [CL-NEU-004]"
TAG = "[CL-NEU-004]"
PARAGRAPH = "Primary endpoint met. " + SENTENCE + " 95% CI for NEUROVIA ARR: 0.14-0.23."


def _result(assessments):
    return CheckResult(
        check_id="medical.plan_x", review_area="Medical", sub_category="s", title="t",
        status=CheckStatus.FAIL,
        examined={"citation_reference": [TAG], "efficacy_claim": [SENTENCE], "statistical_data": [PARAGRAPH]},
        assessments=assessments, unassessed_texts_need_review=False,
        checklist_results=[ChecklistResult(14, "Timeframe stated?", "FAIL"),
                           ChecklistResult(22, "CI or n stated?", "PASS")],
    )


def test_flag_lands_on_the_sentence_not_its_citation_tag_or_paragraph() -> None:
    flagged = check_content_buckets(_result([
        ContentAssessment(SENTENCE, "not_supported", reason="No timeframe.", checklist_id=14)]))["flagged"]
    assert [i["text"] for i in flagged] == [SENTENCE]


def test_partial_quote_claims_only_the_tightest_enclosing_text() -> None:
    flagged = check_content_buckets(_result([
        ContentAssessment("30.8% relative reduction in ARR", "not_supported", checklist_id=14)]))["flagged"]
    assert [i["text"] for i in flagged] == [SENTENCE]


def test_each_checklist_row_shows_only_its_own_verdicts() -> None:
    rows = {r["checklist_id"]: r for r in _serialize_check(_result([
        ContentAssessment(SENTENCE, "not_supported", reason="No timeframe.", checklist_id=14),
        ContentAssessment(SENTENCE, "supported", reason="95% CI given.", checklist_id=22),
    ]))["checklist_results"]}
    assert [i["reason"] for i in rows[22]["content"]["passed"]] == ["95% CI given."]
    assert not rows[22]["content"]["flagged"]                      # #14's FAIL doesn't leak into #22
    assert [i["issue"] for i in rows[14]["content"]["flagged"]] == ["No timeframe."]
