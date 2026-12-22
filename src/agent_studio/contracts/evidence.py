"""Evidence contracts: how well reference PI sections support a claim."""

from enum import StrEnum

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel


class SupportStatus(StrEnum):
    SUPPORTED = "supported"
    PARTIALLY_SUPPORTED = "partially_supported"
    UNSUPPORTED = "unsupported"
    CONFLICTING = "conflicting"
    INSUFFICIENT_EVIDENCE = "insufficient_evidence"


class EvidenceItem(ContractModel):
    section_id: str
    quote: str = Field(description="Verbatim text from the PI section")
    source_block_ids: list[str] = Field(default_factory=list)
    page_number: int | None = Field(default=None, ge=1)


class ClaimEvidence(ContractModel):
    claim_id: str
    support_status: SupportStatus
    evidence: list[EvidenceItem] = Field(default_factory=list)
    qualifier_notes: list[str] = Field(
        default_factory=list,
        description="Dosage, population, indication or limitation differences",
    )
    review_required: bool = True

    @model_validator(mode="after")
    def _evidence_matches_status(self) -> "ClaimEvidence":
        needs_evidence = {
            SupportStatus.SUPPORTED,
            SupportStatus.PARTIALLY_SUPPORTED,
            SupportStatus.CONFLICTING,
        }
        if self.support_status in needs_evidence and not self.evidence:
            raise ValueError(f"{self.support_status.value} requires at least one evidence item")
        return self


class EvidenceMappingResult(ContractModel):
    results: list[ClaimEvidence]
