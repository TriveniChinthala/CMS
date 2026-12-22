"""Pydantic models for the `duplicate_check` reusable tool."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from agent_studio.contracts.base import ContractModel
from agent_studio.tools.context import ExistingClaimRecord


class DuplicateCheckConfig(ContractModel):
    """Configuration for `duplicate_check`."""

    jaccard_threshold: float = Field(default=0.75, ge=0.1, le=1.0)
    min_cover_threshold: float = Field(default=0.84, ge=0.1, le=1.0)
    detect_conflicts: bool = True
    require_same_claim_type: bool = True


class CandidateClaimForDuplicate(ContractModel):
    """Candidate claim passed into `duplicate_check`."""

    claim_id: str
    claim_text: str
    claim_type: str = "other"
    brand_id: int | None = None
    molecule_id: int | None = None
    product_name: str | None = None
    page_number: int | None = None
    source_block_ids: list[str] = Field(default_factory=list)
    source_quote: str | None = None
    source_context: str | None = None


class DuplicateCheckInput(ContractModel):
    """Candidate claims plus optional injected existing claims (or use ScopedClaimsProvider)."""

    claims: list[CandidateClaimForDuplicate]
    existing_claims: list[ExistingClaimRecord] | None = None
    brand_id: int | None = None
    molecule_id: int | None = None


class DuplicateResultItem(ContractModel):
    """Duplicate analysis result for one candidate claim."""

    claim_id: str
    status: Literal["none", "library_duplicate", "in_run_duplicate"] = "none"
    match_kind: Literal["exact", "normalized", "semantic_equivalent"] | None = None
    existing_claim_id: int | str | None = None
    existing_claim_status: str | None = None
    matching_claim_ids: list[str] = Field(default_factory=list)
    matching_claim_text: str | None = None
    similarity_score: float | None = Field(default=None, ge=0.0, le=1.0)
    reason: str | None = None


class ConflictWarning(ContractModel):
    """Material contradiction detected during duplicate/conflict guard pass."""

    claim_id: str
    conflicting_claim_id: str
    category: str
    reason: str


class DuplicateCheckOutput(ContractModel):
    """Output of `duplicate_check`."""

    results: list[DuplicateResultItem] = Field(default_factory=list)
    duplicate_count: int = Field(default=0, ge=0)
    conflicts: list[ConflictWarning] = Field(default_factory=list)
    similarity_backend: str = "in_memory_cms_guards"
    notes: list[str] = Field(default_factory=list)
