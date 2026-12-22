"""Focused regression tests for confirmed ACAROID quality defects (generic, non-hardcoded)."""

from __future__ import annotations

from agent_studio.contracts.claim import CmsClaimType
from agent_studio.contracts.document import Block, BlockType, NormalizedDocument, Page
from agent_studio.ports.llm import LLMRequest, LLMResponse
from agent_studio.tools.catalog.chunker.models import ChunkerConfig, ChunkerInput
from agent_studio.tools.catalog.chunker.tool import chunk_content
from agent_studio.tools.catalog.claim_finder.models import ClaimCandidate, ClaimFinderConfig, ClaimFinderInput
from agent_studio.tools.catalog.claim_finder.tool import find_claims
from agent_studio.tools.catalog.duplicate_check.analyzer import _detect_pair_conflict
from agent_studio.tools.catalog.duplicate_check.tool import DuplicateCheckTool
from agent_studio.tools.catalog.evidence_evaluator.tool import EvidenceEvaluatorTool, SupportStatus
from agent_studio.tools.catalog.source_verifier.models import SourceVerifierConfig, SourceVerifierInput
from agent_studio.tools.catalog.source_verifier.tool import verify_claims_deterministic
from agent_studio.tools.catalog.source_verifier.verifier import (
    has_negation_mismatch,
    interval_within_range,
    supplies_quantities,
)
from agent_studio.tools.context import ApprovedPiSectionRecord, ToolContext


class _SeqLLM:
    def __init__(self, responses: list[LLMResponse]) -> None:
        self._responses = list(responses)
        self.requests: list[LLMRequest] = []

    async def generate(self, request: LLMRequest) -> LLMResponse:
        self.requests.append(request)
        return self._responses.pop(0)


def _ctx(llm=None) -> ToolContext:
    return ToolContext(job_id="j-reg", tenant_id=2, step_id="reg", llm=llm)


def test_negation_mismatch_ignores_unrelated_reassuring_second_sentence():
    claim = (
        "The safety profile in children over 5 years and adolescents treated with ProductX "
        "is comparable with the safety profile in adults."
    )
    pi_quote = (
        "The safety profile in children over 5 years and adolescents treated with ProductX "
        "is comparable with the safety profile in adults. No other risks are expected in "
        "these age groups."
    )
    assert has_negation_mismatch(claim, pi_quote) is False


def test_negation_mismatch_accepts_complement_age_exclusion():
    claim = "ProductX is for patients from 5 years of age and above."
    pi_quote = (
        "Children under 5 years of age are normally not considered suitable for this therapy."
    )
    assert has_negation_mismatch(claim, pi_quote) is False


def test_negation_mismatch_still_catches_real_polarity_inversion():
    assert (
        has_negation_mismatch(
            "ProductX is recommended during pregnancy.",
            "ProductX is not recommended during pregnancy.",
        )
        is True
    )


async def test_evidence_evaluator_retains_verified_primary_citation_when_secondary_fails():
    pi_secs = [
        ApprovedPiSectionRecord(
            pi_section_id=50,
            pi_document_id=6,
            section_code="4.6",
            section_name="Fertility, pregnancy and lactation",
            pi_version="1.0",
            market_verified=True,
            content="There are no or limited data. ProductX is not recommended during pregnancy.",
        ).model_dump(),
        ApprovedPiSectionRecord(
            pi_section_id=66,
            pi_document_id=6,
            section_code="9",
            section_name="Patient Counselling Information",
            pi_version="1.0",
            market_verified=True,
            content="Speak to your doctor before taking this medicine.",
        ).model_dump(),
    ]
    llm = _SeqLLM(
        [
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "supported",
                    "evidence": [
                        {"pi_section_id": 50, "quote": "ProductX is not recommended during pregnancy."},
                        {"pi_section_id": 66, "quote": "Non-matching paraphrased secondary quote."},
                    ],
                    "qualifier_notes": ["PI section 4.6 explicitly states not recommended."],
                },
            )
        ]
    )
    out = await EvidenceEvaluatorTool().invoke(
        {},
        {
            "claims": [
                {
                    "claim_id": "c-preg",
                    "claim_text": "ProductX therapy is not recommended during pregnancy.",
                }
            ],
            "pi_sections": pi_secs,
        },
        _ctx(llm=llm),
    )
    # section_code is forwarded to the LLM prompt payload
    assert '"section_code": "4.6"' in llm.requests[0].untrusted_data
    res = out.results[0]
    assert res.support_status == SupportStatus.SUPPORTED
    assert len(res.evidence) == 1
    assert res.evidence[0].pi_section_id == 50
    assert "secondary_citation_unverified" in res.limitations


async def test_duplicate_check_flags_touching_age_boundary_contradiction_and_cross_page_dup():
    out = await DuplicateCheckTool().invoke(
        {},
        {
            "claims": [
                {
                    "claim_id": "p2_age",
                    "claim_text": "ProductX is for patients from 5 years of age and above.",
                    "claim_type": "patient_population",
                    "page_number": 2,
                },
                {
                    "claim_id": "p4_age",
                    "claim_text": "ProductX is indicated for use in adults, adolescents and children aged up to 5 years.",
                    "claim_type": "patient_population",
                    "page_number": 4,
                },
                {
                    "claim_id": "p2_ind",
                    "claim_text": "ProductX is indicated for the causal treatment of allergic rhinitis triggered by house dust mite allergens.",
                    "claim_type": "patient_population",
                    "page_number": 2,
                },
                {
                    "claim_id": "p4_ind",
                    "claim_text": "ProductX is indicated for the causal treatment of allergic rhinitis triggered by house dust mite allergens.",
                    "claim_type": "efficacy",
                    "page_number": 4,
                },
            ],
            "existing_claims": [],
        },
        _ctx(),
    )
    assert any(
        c.category == "age" and {c.claim_id, c.conflicting_claim_id} == {"p2_age", "p4_age"}
        for c in out.conflicts
    )
    dup_row = next(r for r in out.results if r.claim_id == "p4_ind")
    assert dup_row.status == "in_run_duplicate"
    assert "p2_ind" in dup_row.matching_claim_ids


def test_chunker_separates_dense_pages_into_page_scoped_chunks():
    pages = [
        Page(
            page_number=pg,
            blocks=[
                Block(block_id=f"p{pg}_b{i}", type=BlockType.PARAGRAPH, text=f"Row {i} value {pg}.{i}", page_number=pg)
                for i in range(1, 10)
            ],
        )
        for pg in (1, 2, 3)
    ]
    doc = NormalizedDocument(
        document_id="dense",
        page_count=3,
        pages=pages,
        reading_order=[b.block_id for p in pages for b in p.blocks],
    )
    out = chunk_content(ChunkerConfig(max_tokens=800, overlap_tokens=100), ChunkerInput(document=doc))
    assert len(out.chunks) == 3
    assert [c.pages for c in out.chunks] == [[1], [2], [3]]
    assert len(out.covered_block_ids) == 27


def test_storage_multi_clause_negation_matches_and_catches_inversion():
    evidence = "Store in a refrigerator (2°C – 8°C). Do not freeze. Keep out of the reach of children."
    ok_claim = (
        "ProductX should be stored in a refrigerator (2°C – 8°C), must not be frozen, "
        "and should be kept out of the reach of children."
    )
    bad_claim = (
        "ProductX must not be stored in a refrigerator (2°C – 8°C), must not be frozen, "
        "and should be kept out of the reach of children."
    )
    assert has_negation_mismatch(ok_claim, evidence) is False
    assert has_negation_mismatch(bad_claim, evidence) is True


def test_qualifying_expiry_ceiling_not_treated_as_negation_contradiction():
    evidence = (
        "The shelf-life after first opening is 12 months, but must not exceed the expiry date "
        "stated on the package."
    )
    assert has_negation_mismatch("ProductX should be used within 12 months after opening.", evidence) is False
    # If the claim actually contradicts the expiry ceiling, mismatch must still trigger.
    assert has_negation_mismatch("ProductX may exceed the expiry date after opening.", evidence) is True


def test_shared_unit_age_range_and_no_space_range_matching():
    pi_text = (
        "ProductX is indicated for the use in adults (18 years and above), "
        "adolescents (12 to17 years) and children (5 to 11 years)."
    )
    assert supplies_quantities("ProductX is indicated for patients from 5 years of age and above.", pi_text) is True
    assert supplies_quantities("ProductX is indicated for adolescents 12 years to 17 years.", pi_text) is True
    assert supplies_quantities("ProductX is indicated for children aged 3 years.", pi_text) is False


def test_superscript_footnote_markers_allowed_only_for_explicit_ref_annotations():
    assert supplies_quantities("Broad Allergen Spectrum (referenced as claim 1)", "Broad Allergen\nSpectrum1") is True
    # Must NEVER allow a glued superscript digit to authorize a real clinical dosage quantity.
    assert supplies_quantities("Broad Allergen Spectrum 1 mg", "Broad Allergen\nSpectrum1") is False


def test_interval_within_range_and_benign_touching_age_bounds():
    assert interval_within_range(
        "During introductory treatment, doses are increased weekly.",
        "During dose escalation the injections are administered at 7 to 14 day intervals.",
    ) is True
    assert interval_within_range(
        "During introductory treatment, doses are increased daily.",
        "During dose escalation the injections are administered at 7 to 14 day intervals.",
    ) is False
    # Benign inclusive touching bounds must NOT automatically conflict.
    assert _detect_pair_conflict(
        "Study enrolled patients aged at least 5 years.",
        "Subgroup analysis covered up to 5 years of follow-up.",
    ) is None
    # Pediatric ceiling vs adult/older floor touching at 5 MUST still conflict.
    conflict = _detect_pair_conflict(
        "ProductX is for patients from 5 years of age and above.",
        "ProductX is indicated for adults, adolescents and children aged up to 5 years.",
    )
    assert conflict is not None and conflict[0] == "age"


def test_source_verifier_accepts_verified_heading_and_adjacent_context_only():
    block_text = (
        "Strength A: 1,000 TU/mL, Strength B: 10,000 TU/mL.\n"
        "Following completion of the dose escalation phase, Strength B is used for maintenance treatment.\n"
        "Contraindications\n"
        "Hypersensitivity to any of the excipients.\n"
    )
    doc = NormalizedDocument(
        document_id="d-ctx",
        page_count=1,
        pages=[Page(page_number=1, blocks=[Block(block_id="p1_b1", type=BlockType.PARAGRAPH, text=block_text, page_number=1)])],
        reading_order=["p1_b1"],
    )
    claims = [
        ClaimCandidate(
            claim_id="ci-ok",
            claim_text="ProductX is contraindicated in patients with hypersensitivity to any of the excipients.",
            claim_type=CmsClaimType.SAFETY,
            source_quote="Hypersensitivity to any of the excipients.",
            source_context="Contraindications",
            page_number=1,
            source_block_ids=["p1_b1"],
        ),
        ClaimCandidate(
            claim_id="sb-ok",
            claim_text="Following completion of the dose escalation phase, Strength B (10,000 TU/mL) is used for maintenance treatment.",
            claim_type=CmsClaimType.SAFETY,
            source_quote="Following completion of the dose escalation phase, Strength B is used for maintenance treatment.",
            page_number=1,
            source_block_ids=["p1_b1"],
        ),
        ClaimCandidate(
            claim_id="sb-fake-num",
            claim_text="Following completion of the dose escalation phase, Strength B (50,000 TU/mL) is used for maintenance treatment.",
            claim_type=CmsClaimType.SAFETY,
            source_quote="Following completion of the dose escalation phase, Strength B is used for maintenance treatment.",
            page_number=1,
            source_block_ids=["p1_b1"],
        ),
        ClaimCandidate(
            claim_id="slogan-excl",
            claim_text="REDEFINING ALLERGY CARE",
            claim_type=CmsClaimType.EFFICACY,
            source_quote="Hypersensitivity to any of the excipients.",
            page_number=1,
            source_block_ids=["p1_b1"],
            disposition="excluded",
        ),
    ]
    out = verify_claims_deterministic(SourceVerifierConfig(), SourceVerifierInput(document=doc, claims=claims))
    assert {c.claim_id for c in out.verified} == {"ci-ok", "sb-ok"}
    assert {c.claim_id for c in out.flagged} == {"sb-fake-num"}
    assert "quantity_or_unit_mismatch" in out.flagged[0].reason_codes


def test_fragmented_table_reconstruction_verifies_real_cells_and_rejects_fabricated_values():
    doc = NormalizedDocument(
        document_id="d-tbl",
        page_count=1,
        pages=[
            Page(
                page_number=1,
                blocks=[
                    Block(block_id="p1_b1", type=BlockType.HEADING, text="Introductory treatment", page_number=1),
                    Block(block_id="p1_b2", type=BlockType.PARAGRAPH, text="> 4 weeks", page_number=1),
                    Block(block_id="p1_b3", type=BlockType.PARAGRAPH, text="One step back", page_number=1),
                ],
            )
        ],
        reading_order=["p1_b1", "p1_b2", "p1_b3"],
    )
    claims = [
        ClaimCandidate(
            claim_id="t-ok",
            claim_text="During introductory treatment, if time since last injection is > 4 weeks, go one step back.",
            claim_type=CmsClaimType.SAFETY,
            source_kind="table_reconstruction",
            source_quote="> 4 weeks",
            source_context="Introductory treatment / Dose modification: One step back",
            page_number=1,
            source_block_ids=["p1_b2"],
        ),
        ClaimCandidate(
            claim_id="t-bad-val",
            claim_text="During introductory treatment, if time since last injection is > 9 weeks, go one step back.",
            claim_type=CmsClaimType.SAFETY,
            source_kind="table_reconstruction",
            source_quote="> 4 weeks",
            source_context="Introductory treatment / Dose modification: One step back",
            page_number=1,
            source_block_ids=["p1_b2"],
        ),
        ClaimCandidate(
            claim_id="t-bad-action",
            claim_text="During introductory treatment, if time since last injection is > 4 weeks, double the dose.",
            claim_type=CmsClaimType.SAFETY,
            source_kind="table_reconstruction",
            source_quote="> 4 weeks",
            source_context="Introductory treatment / Dose modification: Double the dose",
            page_number=1,
            source_block_ids=["p1_b2"],
        ),
    ]
    out = verify_claims_deterministic(SourceVerifierConfig(), SourceVerifierInput(document=doc, claims=claims))
    assert {c.claim_id for c in out.verified} == {"t-ok"}
    assert {c.claim_id for c in out.flagged} == {"t-bad-val", "t-bad-action"}


async def test_claim_finder_routes_excluded_slogan_to_rejected_candidates():
    doc = NormalizedDocument(
        document_id="d-sl",
        page_count=1,
        pages=[Page(page_number=1, blocks=[Block(block_id="p1_b1", type=BlockType.HEADING, text="REDEFINING THERAPY", page_number=1)])],
        reading_order=["p1_b1"],
    )
    llm = _SeqLLM(
        [
            LLMResponse(
                text="{}",
                parsed={
                    "claims": [
                        {
                            "claim_text": "REDEFINING THERAPY",
                            "claim_type": "efficacy",
                            "source_block_id": "p1_b1",
                            "source_quote": "REDEFINING THERAPY",
                            "disposition": "excluded",
                            "eligibility_reason": "Promotional slogan",
                        }
                    ]
                },
            )
        ]
    )
    out = await find_claims(ClaimFinderConfig(), ClaimFinderInput(document=doc), llm)
    assert out.claims == []
    assert len(out.rejected_candidates) == 1
    assert out.rejected_candidates[0].reason_code == "excluded_non_factual"


async def test_evidence_evaluator_downgrades_multi_part_when_secondary_citation_fails_and_interval_subset():
    pi_secs = [
        ApprovedPiSectionRecord(
            pi_section_id=46,
            pi_document_id=6,
            section_code="4.2",
            section_name="Posology",
            pi_version="1.0",
            market_verified=True,
            content="During dose escalation the injections are administered at 7 to 14 day intervals. Patients must be monitored for at least 30 minutes.",
        ).model_dump(),
        ApprovedPiSectionRecord(
            pi_section_id=48,
            pi_document_id=6,
            section_code="4.4",
            section_name="Warnings",
            pi_version="1.0",
            market_verified=True,
            content="Only trained physicians may administer.",
        ).model_dump(),
    ]
    llm = _SeqLLM(
        [
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "supported",
                    "evidence": [
                        {"pi_section_id": 46, "quote": "Patients must be monitored for at least 30 minutes."},
                        {"pi_section_id": 48, "quote": "Paraphrased missing quote."},
                    ],
                    "qualifier_notes": [],
                },
            ),
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "conflicting",
                    "evidence": [
                        {"pi_section_id": 46, "quote": "During dose escalation the injections are administered at 7 to 14 day intervals."},
                    ],
                    "qualifier_notes": ["Claim says weekly instead of 7-14 days."],
                },
            ),
        ]
    )
    out = await EvidenceEvaluatorTool().invoke(
        {},
        {
            "claims": [
                {
                    "claim_id": "mp",
                    "claim_text": "Patients must be monitored for at least 30 minutes and must be discharged with an auto-injector.",
                },
                {
                    "claim_id": "wk",
                    "claim_text": "During dose escalation, doses are increased weekly.",
                },
            ],
            "pi_sections": pi_secs,
        },
        _ctx(llm=llm),
    )
    mp = next(r for r in out.results if r.claim_id == "mp")
    wk = next(r for r in out.results if r.claim_id == "wk")
    assert mp.support_status == SupportStatus.PARTIALLY_SUPPORTED
    assert "secondary_citation_unverified" in mp.limitations
    assert wk.support_status == SupportStatus.PARTIALLY_SUPPORTED
    assert "interval_subset_of_pi_range" in wk.limitations


def test_source_verifier_rejects_combining_unrelated_table_rows():
    doc = NormalizedDocument(
        document_id="d-xrow",
        page_count=1,
        pages=[
            Page(
                page_number=1,
                blocks=[
                    Block(
                        block_id="p1_t1",
                        type=BlockType.TABLE,
                        text=(
                            "Time since last injection\tDose modification\n"
                            "<= 3 weeks\tIncrease possible\n"
                            "> 4 weeks\tOne step back\n"
                            "> 5 weeks\tRestart therapy with strength A"
                        ),
                        page_number=1,
                        table_rows=[
                            ["Time since last injection", "Dose modification"],
                            ["<= 3 weeks", "Increase possible"],
                            ["> 4 weeks", "One step back"],
                            ["> 5 weeks", "Restart therapy with strength A"],
                        ],
                    ),
                    Block(
                        block_id="p1_note",
                        type=BlockType.PARAGRAPH,
                        text="Introductory treatment",
                        page_number=1,
                    ),
                ],
            )
        ],
        reading_order=["p1_note", "p1_t1"],
    )
    claims = [
        # Valid single-row claim
        ClaimCandidate(
            claim_id="row-ok",
            claim_text="If time since last injection is > 4 weeks, go one step back.",
            claim_type=CmsClaimType.SAFETY,
            source_kind="table_reconstruction",
            source_quote="> 4 weeks\tOne step back",
            page_number=1,
            source_block_ids=["p1_t1"],
        ),
        # Invalid cross-row combination (condition from row 1 + number from row 3)
        ClaimCandidate(
            claim_id="row-cross-bad",
            claim_text="If time since last injection is <= 3 weeks or > 5 weeks, increase possible.",
            claim_type=CmsClaimType.SAFETY,
            source_kind="table_reconstruction",
            source_quote="<= 3 weeks\tIncrease possible",
            page_number=1,
            source_block_ids=["p1_t1"],
        ),
        # Invalid attempt to pull numbers out of TABLE block via non-table paragraph + table_reconstruction
        ClaimCandidate(
            claim_id="frag-cross-table-bad",
            claim_text="Introductory treatment: > 4 weeks and > 5 weeks restart.",
            claim_type=CmsClaimType.SAFETY,
            source_kind="table_reconstruction",
            source_quote="Introductory treatment",
            source_context="p1_t1",
            page_number=1,
            source_block_ids=["p1_note"],
        ),
    ]
    out = verify_claims_deterministic(SourceVerifierConfig(), SourceVerifierInput(document=doc, claims=claims))
    assert {c.claim_id for c in out.verified} == {"row-ok"}
    assert {c.claim_id for c in out.flagged} == {"row-cross-bad", "frag-cross-table-bad"}


async def test_evidence_evaluator_downgrades_when_expiry_caveat_omitted():
    pi_secs = [
        ApprovedPiSectionRecord(
            pi_section_id=61,
            pi_document_id=6,
            section_code="8.2",
            section_name="Shelf life",
            pi_version="1.0",
            market_verified=True,
            content="The shelf-life after first opening is 12 months, but must not exceed the expiry date stated on the package.",
        ).model_dump()
    ]
    llm = _SeqLLM(
        [
            LLMResponse(
                text="{}",
                parsed={
                    "support_status": "supported",
                    "evidence": [
                        {
                            "pi_section_id": 61,
                            "quote": "The shelf-life after first opening is 12 months, but must not exceed the expiry date stated on the package.",
                        }
                    ],
                    "qualifier_notes": [],
                },
            )
        ]
    )
    out = await EvidenceEvaluatorTool().invoke(
        {},
        {
            "claims": [
                {
                    "claim_id": "exp-omit",
                    "claim_text": "ProductX should be used within 12 months after opening.",
                }
            ],
            "pi_sections": pi_secs,
        },
        _ctx(llm=llm),
    )
    res = out.results[0]
    assert res.support_status == SupportStatus.PARTIALLY_SUPPORTED
    assert "omitted_qualifying_condition" in res.limitations
