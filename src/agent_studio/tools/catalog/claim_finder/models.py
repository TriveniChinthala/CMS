"""Pydantic models for the `claim_finder` reusable tool."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.claim import CmsClaimCategory, CmsClaimType
from agent_studio.contracts.document import NormalizedDocument
from agent_studio.contracts.section import Section
from agent_studio.tools.catalog.chunker.models import TextChunk


class ClaimFinderConfig(ContractModel):
    """Configuration for `claim_finder`."""

    model_alias: str = Field(default="default-large", min_length=1)
    max_tokens: int = Field(default=4096, ge=1, le=16384)
    temperature: float = Field(default=0.0, ge=0.0, le=1.0)
    max_chunk_tokens: int = Field(default=1500, ge=64, le=32000)
    max_retries: int = Field(default=2, ge=0, le=5)
    retry_backoff_seconds: float = Field(default=0.0, ge=0.0, le=10.0)


class ClaimFinderInput(ContractModel):
    """Accepts pre-chunked content from `chunker`, a `NormalizedDocument`, or `Section` list."""

    document_id: str | None = None
    chunks: list[TextChunk] | None = None
    document: NormalizedDocument | None = None
    sections: list[Section] | None = None

    @model_validator(mode="after")
    def _require_source(self) -> ClaimFinderInput:
        if self.chunks is None and self.document is None and self.sections is None:
            raise ValueError("Provide at least one of `chunks`, `document`, or `sections`")
        return self


class ClaimProvenanceOccurrence(ContractModel):
    "Individual occurrence of a claim candidate (preserves provenance across repeated occurrences)."

    chunk_index: int = Field(ge=1)
    page_number: int | None = Field(default=None, ge=1)
    source_block_ids: list[str] = Field(default_factory=list)
    section_id: str | None = None
    section_title: str | None = None
    source_quote: str
    source_context: str | None = None


class ClaimCandidate(ContractModel):
    """Extracted claim candidate awaiting verification by `source_verifier`."""

    claim_id: str
    claim_text: str
    claim_type: CmsClaimType
    claim_category: CmsClaimCategory | None = None
    source_kind: Literal["verbatim", "contextual_prose", "table_reconstruction"] = "verbatim"
    source_quote: str
    source_context: str | None = None
    page_number: int | None = Field(default=None, ge=1)
    source_block_ids: list[str] = Field(default_factory=list)
    section_id: str | None = None
    section_title: str | None = None
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    disposition: Literal[
        "propose",
        "excluded",
        "eligibility_review",
        "classification_review",
        "evidence_review",
    ] = "propose"
    eligibility_reason: str | None = None
    requires_source_verification: bool = True
    provenance_occurrences: list[ClaimProvenanceOccurrence] = Field(default_factory=list)


class RejectedClaimDiagnostic(ContractModel):
    """Explicit diagnostic for malformed, untyped, or missing-provenance model candidates."""

    chunk_index: int = Field(ge=1)
    candidate_index: int = Field(ge=1)
    raw_claim_text: str | None = None
    raw_claim_type: str | None = None
    reason_code: str
    reason: str


class ClaimFinderOutput(ContractModel):
    """Output of `claim_finder`."""

    document_id: str
    claims: list[ClaimCandidate] = Field(default_factory=list)
    rejected_candidates: list[RejectedClaimDiagnostic] = Field(default_factory=list)
    chunks_processed: int = Field(default=0, ge=0)
    warnings: list[str] = Field(default_factory=list)
    input_tokens: int = Field(default=0, ge=0)
    output_tokens: int = Field(default=0, ge=0)
