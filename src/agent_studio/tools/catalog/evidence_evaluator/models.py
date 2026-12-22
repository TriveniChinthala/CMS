"""Pydantic models for the `evidence_evaluator` reusable tool."""

from __future__ import annotations

from enum import StrEnum
from typing import Literal

from pydantic import Field

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.section import Section
from agent_studio.tools.context import ApprovedPiSectionRecord


class SupportStatus(StrEnum):
    """Verified support classifications from agent-studio/contracts/evidence.py."""

    SUPPORTED = "supported"
    PARTIALLY_SUPPORTED = "partially_supported"
    UNSUPPORTED = "unsupported"
    CONFLICTING = "conflicting"
    INSUFFICIENT_EVIDENCE = "insufficient_evidence"


class EvidenceEvaluatorConfig(ContractModel):
    """Configuration for `evidence_evaluator`."""

    model_alias: str = Field(default="default-large", min_length=1)
    max_tokens: int = Field(default=2048, ge=1, le=16384)
    temperature: float = Field(default=0.0, ge=0.0, le=1.0)
    max_retries: int = Field(default=2, ge=0, le=5)
    retry_backoff_seconds: float = Field(default=0.0, ge=0.0, le=10.0)
    require_verified_pi_version: bool = True
    grading_policy: dict[str, Literal["A", "B", "C", "insufficient"]] | None = Field(
        default=None,
        description=(
            "Optional explicit SME-approved mapping from SupportStatus to "
            "A/B/C/insufficient. If None, grades remain unresolved."
        ),
    )


class ClaimForEvidence(ContractModel):
    claim_id: str
    claim_text: str
    claim_type: str = "other"
    source_quote: str | None = None
    product_name: str | None = None


class EvidenceEvaluatorInput(ContractModel):
    "Input claims plus explicit approved PI sections (or product_id for ScopedEvidenceProvider)."

    claims: list[ClaimForEvidence]
    product_id: int | None = None
    brand_id: int | None = None
    pi_document_id: int | None = None
    pi_sections: list[ApprovedPiSectionRecord] | None = None
    sections: list[Section] | None = None
    known_product_names: list[str] = Field(default_factory=list)


class GroundedEvidenceItem(ContractModel):
    pi_section_id: int | str
    pi_document_id: int | None = None
    pi_version: str | None = None
    section_name: str
    quote: str
    page_number: int | None = None
    source_block_ids: list[str] = Field(default_factory=list)


class EvaluatedClaimEvidence(ContractModel):
    claim_id: str
    support_status: SupportStatus
    grade: Literal["A", "B", "C", "insufficient"] | None = None
    grade_status: Literal["unresolved", "policy_applied"] = "unresolved"
    evidence: list[GroundedEvidenceItem] = Field(default_factory=list)
    qualifier_notes: list[str] = Field(default_factory=list)
    limitations: list[str] = Field(default_factory=list)
    review_required: bool = True


class EvidenceEvaluatorOutput(ContractModel):
    results: list[EvaluatedClaimEvidence] = Field(default_factory=list)
    pi_document_id: int | None = None
    pi_version: str | None = None
    limitations: list[str] = Field(default_factory=list)
    input_tokens: int = Field(default=0, ge=0)
    output_tokens: int = Field(default=0, ge=0)
