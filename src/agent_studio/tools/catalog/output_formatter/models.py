"""Pydantic models for `output_formatter` aligned with CMS `CreateClaimDraftInput`."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import Field, field_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.claim import CmsClaimType

MAX_CLAIM_TEXT_VARIATIONS = 9


class ClaimPiLinkPayload(ContractModel):
    """Exact CMS `ClaimPiLinkInput` shape (`claimLibrary.ts`)."""

    pi_section_id: int = Field(gt=0)
    page_reference: str | None = None


class CreateClaimDraftPayload(ContractModel):
    """Exact CMS `CreateClaimDraftInput` shape (`claimLibrary.ts` lines 250-260)."""

    name: str | None = None
    claimText: str = Field(min_length=1)
    claimType: CmsClaimType
    brandId: int | None = Field(default=None, gt=0)
    moleculeId: int | None = Field(default=None, gt=0)
    indicationId: int | None = Field(default=None, gt=0)
    piLinks: list[ClaimPiLinkPayload] = Field(default_factory=list)
    pairedClaimIds: list[int] = Field(default_factory=list)
    textVariations: list[str] = Field(default_factory=list, max_length=MAX_CLAIM_TEXT_VARIATIONS)

    @field_validator("claimText")
    @classmethod
    def _non_empty_text(cls, v: str) -> str:
        clean = v.strip()
        if not clean:
            raise ValueError("claimText must not be blank")
        return clean

    @field_validator("pairedClaimIds")
    @classmethod
    def _positive_paired_ids(cls, vals: list[int]) -> list[int]:
        for v in vals:
            if v <= 0:
                raise ValueError("pairedClaimIds must contain positive integers")
        return vals


class ClaimDraftSourceInput(ContractModel):
    claim_id: str = Field(min_length=1)
    name: str | None = None
    claim_text: str = Field(min_length=1)
    claim_type: CmsClaimType
    brand_id: int | None = Field(default=None, gt=0)
    molecule_id: int | None = Field(default=None, gt=0)
    indication_id: int | None = Field(default=None, gt=0)
    page_number: int | None = Field(default=None, ge=1)
    source_block_ids: list[str] = Field(default_factory=list)
    source_quote: str | None = None
    source_kind: str | None = None
    verification_status: str | None = None
    pi_links: list[ClaimPiLinkPayload] = Field(default_factory=list)
    paired_claim_ids: list[int] = Field(default_factory=list)
    text_variations: list[str] = Field(default_factory=list, max_length=MAX_CLAIM_TEXT_VARIATIONS)


class OutputFormatterConfig(ContractModel):
    require_evidence: bool = True
    require_complete_coverage: bool = True
    require_safe_content: bool = True
    require_approval: bool = True
    require_resolved_grade: bool = False
    block_on_duplicates: bool = True


class OutputFormatterInput(ContractModel):
    document_id: str | None = None
    brand_id: int | None = Field(default=None, gt=0)
    molecule_id: int | None = Field(default=None, gt=0)
    indication_id: int | None = Field(default=None, gt=0)
    claims: list[ClaimDraftSourceInput] = Field(default_factory=list)
    flagged_claims: list[dict[str, Any]] = Field(default_factory=list)
    evidence_results: list[dict[str, Any]] = Field(default_factory=list)
    duplicate_results: list[dict[str, Any]] = Field(default_factory=list)
    duplicate_conflicts: list[dict[str, Any]] = Field(default_factory=list)
    coverage_result: dict[str, Any] | None = None
    safety_result: dict[str, Any] | None = None
    approval_result: dict[str, Any] | None = None


class ClaimDraftSourceV1_1Input(ClaimDraftSourceInput):
    """v1.1.0 claim draft source carrying optional per-item provenance for multi-document flows."""

    document_id: str | None = None
    source_index: int | None = Field(default=None, ge=0)


class OutputFormatterV1_1Input(OutputFormatterInput):
    """v1.1.0 input allowing explicit per-claim `document_id` and `source_index` provenance."""

    claims: list[ClaimDraftSourceV1_1Input] = Field(default_factory=list)


class FormattedClaimDraft(ContractModel):
    claim_id: str
    draft: CreateClaimDraftPayload
    import_eligibility: Literal["eligible", "pending", "blocked"]
    blocking_reasons: list[str] = Field(default_factory=list)
    pending_reasons: list[str] = Field(default_factory=list)
    source_provenance: dict[str, Any] = Field(default_factory=dict)
    evidence_assessment: dict[str, Any] | None = None
    duplicate_info: dict[str, Any] | None = None
    verification_flags: list[dict[str, Any]] = Field(default_factory=list)
    coverage_status: dict[str, Any] | None = None
    safety_flags: list[dict[str, Any]] = Field(default_factory=list)
    approval_decision: dict[str, Any] | None = None


class OutputFormatterOutput(ContractModel):
    document_id: str | None = None
    status: Literal["draft_payload_only"] = "draft_payload_only"
    import_executed: Literal[False] = False
    overall_eligibility: Literal["eligible", "pending", "blocked"]
    eligible_count: int = Field(default=0, ge=0)
    pending_count: int = Field(default=0, ge=0)
    blocked_count: int = Field(default=0, ge=0)
    drafts: list[FormattedClaimDraft] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)
