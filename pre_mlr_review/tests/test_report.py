"""Tests for report assembly (group -> texts model)."""

from __future__ import annotations

from mlr_backend.agents.base import (
    CheckResult,
    ContentAssessment,
    Evidence,
    FlaggedContent,
)
from mlr_backend.core.enums import CheckStatus, MaterialType
from mlr_backend.reporting.report import (
    build_report,
    check_content_buckets,
    classification_summary,
    compute_overall_status,
    summarize,
)


class _FakeContext:
    """Minimal stand-in for ReviewContext (only what report.py reads)."""

    def __init__(self, group_counts, groups_map, material_type=MaterialType.DETAIL_AID):
        self._counts = group_counts
        self._map = groups_map
        self.material_type = material_type

    def group_counts(self):
        return self._counts

    def groups_map(self):
        return self._map


def _result(status: CheckStatus, check_id: str = "x") -> CheckResult:
    return CheckResult(
        check_id=check_id,
        review_area="Medical",
        sub_category="Sub",
        title="A check",
        status=status,
    )


def _verified_evidence() -> Evidence:
    return Evidence(
        source_doc="SRC_DERMACLAR_03_ApprovedLabel_2024.pdf",
        snippet="indicated for moderate-to-severe plaque psoriasis",
        page=3,
        score=0.87,
        section="Indications",
        verified=True,
        version="2024",
    )


def test_pass_check_puts_examined_texts_under_passed() -> None:
    check = _result(CheckStatus.PASS, "medical.a")
    check.examined = {"efficacy_claim": ["For plaque psoriasis in adults"]}
    check.evidence = [_verified_evidence()]

    content = check_content_buckets(check)
    item = content["passed"][0]
    assert item["text"] == "For plaque psoriasis in adults"
    # Each item carries its content group(s) and the source evidence below it.
    assert item["groups"] == ["efficacy_claim"]
    assert item["evidence"][0]["page"] == 3
    assert item["evidence"][0]["verified"] is True
    assert content["flagged"] == []
    assert content["needs_review"] == []


def test_fail_check_splits_flagged_from_passed() -> None:
    check = _result(CheckStatus.FAIL, "medical.b")
    check.examined = {
        "efficacy_claim": [
            "Cures psoriasis completely",
            "For plaque psoriasis in adults",
        ]
    }
    check.flagged_content = [
        FlaggedContent(text="Cures psoriasis completely", issue="overclaim")
    ]
    check.evidence = [_verified_evidence()]

    content = check_content_buckets(check)
    flagged = content["flagged"][0]
    assert flagged["text"] == "Cures psoriasis completely"
    assert flagged["issue"] == "overclaim"
    assert flagged["groups"] == ["efficacy_claim"]
    assert flagged["evidence"][0]["source_doc"].startswith("SRC_")
    # Examined texts the check did NOT flag passed this check.
    assert content["passed"][0]["text"] == "For plaque psoriasis in adults"
    assert content["passed"][0]["evidence"][0]["verified"] is True
    assert content["needs_review"] == []


def test_structural_fail_without_flags_flags_examined_not_passes_it() -> None:
    # A check that FAILs for a whole-document reason (no per-item flags) must not
    # show its examined content as "passed" - it flags it with the rationale.
    check = _result(CheckStatus.FAIL, "legal.disclaimers_present")
    check.rationale = "A required disclaimer appears to be missing."
    check.examined = {"comparative_claim": ["30.8% relative reduction versus comparator"]}

    content = check_content_buckets(check)
    assert content["passed"] == []
    flagged = content["flagged"][0]
    assert flagged["text"] == "30.8% relative reduction versus comparator"
    assert flagged["issue"] == "A required disclaimer appears to be missing."
    assert content["needs_review"] == []


def test_needs_review_check_puts_examined_texts_in_review() -> None:
    check = _result(CheckStatus.NEEDS_REVIEW, "legal.c")
    check.rationale = "No supporting evidence found."
    check.examined = {"disclaimer": ["Results may vary."]}

    content = check_content_buckets(check)
    assert content["passed"] == []
    item = content["needs_review"][0]
    assert item["text"] == "Results may vary."
    assert item["reason"] == "No supporting evidence found."
    assert item["groups"] == ["disclaimer"]


def test_only_top_citation_shown_per_sentence_legacy() -> None:
    # Legacy path with several verified chunks: each sentence shows ONLY the
    # single highest-scoring citation, not the whole retrieved set.
    check = _result(CheckStatus.PASS, "legal.claims_substantiated")
    check.examined = {"efficacy_claim": ["Proven relapse-rate reduction"]}
    check.evidence = [
        Evidence(source_doc="A", snippet="weak", page=1, score=0.40, verified=True),
        Evidence(source_doc="B", snippet="best", page=2, score=0.95, verified=True),
        Evidence(source_doc="C", snippet="mid", page=3, score=0.70, verified=True),
    ]

    content = check_content_buckets(check)
    ev = content["passed"][0]["evidence"]
    assert len(ev) == 1
    assert ev[0]["snippet"] == "best"


def test_per_sentence_keeps_model_quote_order_not_score() -> None:
    # Per-sentence path: the model lists its most-relevant quote FIRST; we keep
    # that order rather than re-sorting by retrieval score.
    check = _result(CheckStatus.PASS, "legal.claims_substantiated")
    check.examined = {"efficacy_claim": ["Proven relapse-rate reduction"]}
    check.assessments = [
        ContentAssessment(
            content="Proven relapse-rate reduction",
            verdict="supported",
            reason="Matches the trial.",
            evidence=[
                # Model's primary (first) citation, despite a lower retrieval score.
                Evidence(source_doc="A", snippet="primary", page=1, score=0.50, verified=True),
                Evidence(source_doc="B", snippet="secondary", page=2, score=0.91, verified=True),
            ],
        )
    ]

    content = check_content_buckets(check)
    ev = content["passed"][0]["evidence"]
    assert len(ev) == 1
    assert ev[0]["snippet"] == "primary"


def test_flagged_item_shows_its_contradicting_citation() -> None:
    # A not_supported sentence must still carry the source passage it was judged
    # against (the basis for flagging), not be left with no citation.
    check = _result(CheckStatus.FAIL, "legal.claims_substantiated")
    check.examined = {"statistical_data": ["The most common AEs were X, Y, Z"]}
    check.assessments = [
        ContentAssessment(
            content="The most common AEs were X, Y, Z",
            verdict="not_supported",
            reason="Source lists different reactions.",
            suggestion="List the source's reactions: A, B, C.",
            evidence=[
                Evidence(
                    source_doc="SRC_LABEL.pdf",
                    snippet="most common reactions were A, B, C",
                    page=2,
                    score=0.80,
                    verified=True,
                )
            ],
        )
    ]

    content = check_content_buckets(check)
    flagged = content["flagged"][0]
    assert flagged["issue"] == "Source lists different reactions."
    # Flagged items carry an actionable suggestion.
    assert flagged["suggestion"] == "List the source's reactions: A, B, C."
    assert flagged["evidence"][0]["snippet"] == "most common reactions were A, B, C"


def test_unverified_evidence_is_not_attached_to_content() -> None:
    check = _result(CheckStatus.PASS, "medical.a")
    check.examined = {"efficacy_claim": ["For adults"]}
    unverified = _verified_evidence()
    unverified.verified = False
    check.evidence = [unverified]

    content = check_content_buckets(check)
    assert content["passed"][0]["evidence"] == []


def test_buckets_use_assessments_with_containment_matching() -> None:
    # The model assessed the headline WITHOUT the "Subject: " prefix; the
    # examined text must still land in flagged (containment, not equality).
    check = _result(CheckStatus.FAIL, "legal.a")
    check.examined = {
        "headline_key_message": [
            "Subject: HEPATIRA: proven efficacy with fair-balance safety"
        ],
        "efficacy_claim": ["SVR12 was 97.4% in HEP-2022-GT1-501"],
    }
    check.assessments = [
        ContentAssessment(
            content="HEPATIRA: proven efficacy with fair-balance safety",
            verdict="not_supported",
            reason="Fair-balance safety is unsupported.",
        ),
        ContentAssessment(
            content="SVR12 was 97.4% in HEP-2022-GT1-501",
            verdict="supported",
            reason="Matches the CSR result.",
            evidence=[_verified_evidence()],
        ),
    ]

    content = check_content_buckets(check)
    assert len(content["flagged"]) == 1
    flagged = content["flagged"][0]
    assert flagged["text"].startswith("Subject: HEPATIRA")
    assert flagged["issue"] == "Fair-balance safety is unsupported."
    # The flagged headline must NOT also appear under passed.
    assert all("HEPATIRA" not in p["text"] for p in content["passed"])

    passed = content["passed"][0]
    assert passed["text"] == "SVR12 was 97.4% in HEP-2022-GT1-501"
    assert passed["reason"] == "Matches the CSR result."
    # Per-item evidence: only this item's quote.
    assert passed["evidence"][0]["page"] == 3


def test_unassessed_passed_text_still_gets_a_citation() -> None:
    # The model assessed only one of two examined texts; the other falls back to
    # "passed" and must still carry the check's strongest verified citation, not
    # be shown citation-less.
    check = _result(CheckStatus.PASS, "regulatory.fair_balance")
    check.examined = {
        "efficacy_claim": ["95% CI for NEUROVIA ARR: 0.14-0.23.", "Primary endpoint met"]
    }
    check.evidence = [_verified_evidence()]
    check.assessments = [
        ContentAssessment(
            content="Primary endpoint met",
            verdict="supported",
            reason="Matches the label result.",
            evidence=[_verified_evidence()],
        )
    ]

    content = check_content_buckets(check)
    fallback = [p for p in content["passed"] if p["text"].startswith("95% CI")][0]
    assert fallback["evidence"], "fallback-passed item must still show a citation"
    assert fallback["evidence"][0]["verified"] is True


def test_cannot_verify_assessment_goes_to_needs_review() -> None:
    check = _result(CheckStatus.PASS, "medical.a")
    check.examined = {"efficacy_claim": ["For adults"]}
    check.assessments = [
        ContentAssessment(
            content="For adults", verdict="cannot_verify",
            reason="No source passage covers the population.",
        )
    ]

    content = check_content_buckets(check)
    assert content["passed"] == []
    item = content["needs_review"][0]
    assert item["text"] == "For adults"
    assert item["reason"] == "No source passage covers the population."


def test_error_check_treated_as_needs_review() -> None:
    check = _result(CheckStatus.ERROR, "legal.d")
    check.rationale = "System error; manual review required."
    check.examined = {"disclaimer": ["See PI."]}

    content = check_content_buckets(check)
    assert content["needs_review"][0]["text"] == "See PI."


def test_serialized_check_carries_content_buckets() -> None:
    ctx = _FakeContext({}, {})
    check = _result(CheckStatus.PASS, "medical.a")
    check.examined = {"efficacy_claim": ["For adults"]}
    report = build_report(
        ctx, [check], review_id="r1", document_name="d.pdf",
        created_at="t0", completed_at="t1",
    )
    serialized = report["checks"][0]
    assert serialized["content"]["passed"][0]["text"] == "For adults"
    # No separate top-level block.
    assert "content_review" not in report


def test_overall_status_is_fail_if_any_check_fails() -> None:
    results = [_result(CheckStatus.PASS), _result(CheckStatus.FAIL)]
    assert compute_overall_status(results) == "fail"


def test_overall_status_is_needs_review_if_no_fail_but_some_needs_review() -> None:
    results = [_result(CheckStatus.PASS), _result(CheckStatus.NEEDS_REVIEW)]
    assert compute_overall_status(results) == "needs_review"


def test_overall_status_is_pass_when_all_pass() -> None:
    assert compute_overall_status([_result(CheckStatus.PASS)]) == "pass"


def test_overall_status_is_needs_review_when_no_checks() -> None:
    assert compute_overall_status([]) == "needs_review"


def test_summarize_counts_each_status() -> None:
    results = [
        _result(CheckStatus.PASS),
        _result(CheckStatus.PASS),
        _result(CheckStatus.FAIL),
        _result(CheckStatus.NEEDS_REVIEW),
        _result(CheckStatus.ERROR),
    ]
    assert summarize(results) == {
        "total": 5,
        "passed": 2,
        "failed": 1,
        "needs_review": 1,
        "error": 1,
    }


def test_classification_summary_returns_group_map_and_counts() -> None:
    ctx = _FakeContext(
        {"efficacy_claim": 2, "dosing_administration": 1},
        {
            "efficacy_claim": ["Cuts risk 40%", "Improves PFS"],
            "dosing_administration": ["5 mg once daily"],
        },
    )

    summary = classification_summary(ctx)

    assert summary["group_counts"] == {"efficacy_claim": 2, "dosing_administration": 1}
    assert summary["groups"]["dosing_administration"] == ["5 mg once daily"]


def test_build_report_assembles_full_payload() -> None:
    ctx = _FakeContext({"efficacy_claim": 1}, {"efficacy_claim": ["Cuts risk 60%"]})
    failing = CheckResult(
        check_id="medical.efficacy_within_indication",
        review_area="Medical",
        sub_category="Scientific & Clinical Accuracy",
        title="Efficacy within indication",
        status=CheckStatus.FAIL,
        confidence=0.82,
        rationale="Claim exceeds approved indication",
        evidence=[Evidence(source_doc="LABEL", snippet="T2DM", page=2, score=0.8)],
        flagged_content=[FlaggedContent(text="cures cancer", issue="off-label")],
        target_groups=["efficacy_claim", "indication_statement"],
        examined={"efficacy_claim": ["Cuts risk 60%"]},
    )

    report = build_report(
        ctx,
        [failing, _result(CheckStatus.PASS)],
        review_id="r1",
        document_name="brochure.pdf",
        created_at="2026-06-03T10:00:00+00:00",
        completed_at="2026-06-03T10:01:00+00:00",
    )

    assert report["review_id"] == "r1"
    assert report["material_type"] == "detail_aid"
    assert report["overall_status"] == "fail"
    assert report["summary"]["total"] == 2
    assert report["classification"]["groups"] == {"efficacy_claim": ["Cuts risk 60%"]}

    check = report["checks"][0]
    assert check["check_id"] == "medical.efficacy_within_indication"
    assert check["status"] == "fail"
    assert check["flagged_content"] == [{"text": "cures cancer", "issue": "off-label"}]
    assert check["evidence"][0]["source_doc"] == "LABEL"
    assert check["target_groups"] == ["efficacy_claim", "indication_statement"]
    assert check["examined"] == {"efficacy_claim": ["Cuts risk 60%"]}


def test_prompt_version_helper_returns_version() -> None:
    from mlr_backend.core.prompts import prompt_version
    assert prompt_version().isdigit()


def test_report_dict_can_carry_prompt_version() -> None:
    from mlr_backend.core.prompts import prompt_version
    report = {}
    report["prompt_version"] = prompt_version()
    assert report["prompt_version"] == prompt_version()


def test_items_carry_llm_confidence_not_retrieval_score() -> None:
    # The per-item confidence shown to reviewers is the model's verdict
    # certainty (0-100), independent of the retrieval similarity score.
    check = _result(CheckStatus.FAIL, "legal.a")
    check.examined = {"efficacy_claim": ["Claim A", "Claim B"]}
    check.assessments = [
        ContentAssessment(
            content="Claim A", verdict="not_supported", confidence=88.0,
            reason="Contradicts the label.",
        ),
        ContentAssessment(
            content="Claim B", verdict="supported", confidence=95.0,
            reason="Matches the CSR.", evidence=[_verified_evidence()],
        ),
    ]

    content = check_content_buckets(check)
    assert content["flagged"][0]["confidence"] == 88.0
    assert content["passed"][0]["confidence"] == 95.0


def test_assessment_confidence_parsed_and_clamped() -> None:
    from mlr_backend.agents.base import _parse_assessments

    data = {"content_assessments": [
        {"content": "A", "verdict": "supported", "confidence": 87},
        {"content": "B", "verdict": "supported", "confidence": 250},
        {"content": "C", "verdict": "supported", "confidence": "bad"},
        {"content": "D", "verdict": "supported"},
    ]}
    parsed = _parse_assessments(data)
    assert [a.confidence for a in parsed] == [87.0, 100.0, 0.0, 0.0]
