import pytest
from pydantic import ValidationError

from agent_studio.contracts.claim import Claim
from agent_studio.contracts.document import ExtractedDocument, NormalizedDocument
from agent_studio.contracts.evidence import ClaimEvidence, EvidenceItem, SupportStatus
from agent_studio.contracts.section import Section, SectionTaxonomy, TaxonomyEntry
from agent_studio.contracts.validation import Severity, ValidationIssue, ValidationReport
from tests.conftest import make_document


def test_document_round_trip():
    doc = make_document()
    assert ExtractedDocument.model_validate(doc.model_dump()) == doc


def test_duplicate_block_ids_rejected():
    data = make_document().model_dump()
    data["pages"][0]["blocks"][1]["block_id"] = data["pages"][0]["blocks"][0]["block_id"]
    with pytest.raises(ValidationError):
        ExtractedDocument.model_validate(data)


def test_page_count_must_match():
    data = make_document().model_dump()
    data["page_count"] = 5
    with pytest.raises(ValidationError):
        ExtractedDocument.model_validate(data)


def test_unknown_fields_rejected():
    data = make_document().model_dump()
    data["surprise"] = 1
    with pytest.raises(ValidationError):
        ExtractedDocument.model_validate(data)


def test_reading_order_must_reference_real_blocks():
    data = make_document().model_dump()
    data["reading_order"] = ["p1_b1", "missing"]
    with pytest.raises(ValidationError):
        NormalizedDocument.model_validate(data)
    data["reading_order"] = ["p1_b1", "p1_b2"]
    assert NormalizedDocument.model_validate(data).block("p1_b2").text == "Body text"


def test_section_page_range_and_taxonomy_codes():
    with pytest.raises(ValidationError):
        Section(
            section_id="s", title="t", content="c", page_start=3, page_end=2, source_block_ids=[]
        )
    entry = TaxonomyEntry(code="4.1", title="Therapeutic indications")
    with pytest.raises(ValidationError):
        SectionTaxonomy(taxonomy_id="t", version="1", entries=[entry, entry])


def test_claim_requires_source_block_and_quote():
    with pytest.raises(ValidationError):
        Claim(claim_id="c", claim_text="x", page_number=1, source_block_ids=[], source_quote="x")


def test_evidence_rules():
    # Insufficient evidence may be empty: the tool must not force a match.
    ok = ClaimEvidence(claim_id="c", support_status=SupportStatus.INSUFFICIENT_EVIDENCE)
    assert ok.evidence == [] and ok.review_required
    with pytest.raises(ValidationError):
        ClaimEvidence(claim_id="c", support_status=SupportStatus.SUPPORTED)
    ClaimEvidence(
        claim_id="c",
        support_status=SupportStatus.SUPPORTED,
        evidence=[EvidenceItem(section_id="s", quote="q")],
    )


def test_report_passed_only_without_errors():
    warn = ValidationIssue(severity=Severity.WARNING, code="w", message="m")
    err = ValidationIssue(severity=Severity.ERROR, code="e", message="m")
    assert ValidationReport(issues=[warn]).passed
    assert not ValidationReport(issues=[warn, err]).passed
