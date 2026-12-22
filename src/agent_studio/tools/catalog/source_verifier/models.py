"""Pydantic models for the `source_verifier` reusable tool."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import Block, NormalizedDocument
from agent_studio.tools.catalog.claim_finder.models import ClaimCandidate


class SourceVerifierConfig(ContractModel):
    """Configuration for `source_verifier`."""

    require_block_match: bool = True
    require_page_match: bool = True
    check_qualifiers: bool = True
    use_llm_semantic_check: bool = False
    model_alias: str = Field(default="default-large", min_length=1)
    max_excerpt_chars: int = Field(default=1500, ge=100, le=10_000)


class SourceVerifierInput(ContractModel):
    """Claims to verify against the source document."""

    document: NormalizedDocument
    claims: list[ClaimCandidate]
    extra_blocks: list[Block] = Field(default_factory=list)


class VerifiedClaim(ContractModel):
    """Claim that passed all source verification checks."""

    claim_id: str
    claim_text: str
    claim_type: str
    page_number: int | None = None
    source_block_ids: list[str] = Field(default_factory=list)
    source_quote: str
    source_kind: str = "verbatim"
    verification_status: Literal["verified"] = "verified"


class FlaggedClaim(ContractModel):
    """Claim flagged or unverifiable during source verification."""

    claim_id: str
    claim_text: str
    claim_type: str
    page_number: int | None = None
    source_block_ids: list[str] = Field(default_factory=list)
    source_quote: str
    verification_status: Literal["flagged", "unverifiable"]
    reason_codes: list[str]
    reasons: list[str]


class SourceVerifierOutput(ContractModel):
    """Verification output exposing `verified`, `flagged`, and `flagged_count`."""

    document_id: str
    verified: list[VerifiedClaim] = Field(default_factory=list)
    flagged: list[FlaggedClaim] = Field(default_factory=list)
    verified_count: int = Field(default=0, ge=0)
    flagged_count: int = Field(default=0, ge=0)
    unverifiable_count: int = Field(default=0, ge=0)
