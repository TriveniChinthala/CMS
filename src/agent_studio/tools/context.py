"""Minimal shared ToolContext and explicit adapter/provider protocols."""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, runtime_checkable
from uuid import UUID

from pydantic import Field

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import DocumentRef
from agent_studio.contracts.section import SectionExtractionResult
from agent_studio.core.exceptions import ToolConfigError
from agent_studio.ports.llm import LLMPort as LLMAdapter
from agent_studio.ports.storage import StoragePort


class ExistingClaimRecord(ContractModel):
    """Read-only existing claim row returned by a ScopedClaimsProvider."""

    id: int | str
    claim_text: str
    claim_type: str
    approval_status: str = "approved"
    tenant_id: int | None = None
    brand_id: int | None = None
    molecule_id: int | None = None
    product_name: str | None = None
    similarity_score: float | None = None


class ApprovedPiSectionRecord(ContractModel):
    """Read-only approved PI section returned by a ScopedEvidenceProvider."""

    pi_section_id: int
    pi_document_id: int
    section_name: str
    section_code: str | None = None
    pi_version: str | None = None
    pi_country_code: str | None = None
    market_verified: bool = False
    has_content: bool = True
    content: str | None = None


class PiScopeInfo(ContractModel):
    status: Literal[
        "resolved",
        "no_brand",
        "multi_market_scope",
        "unrecognized_country",
        "no_active_pi",
        "ambiguous_pi_versions",
        "linked_pi_not_found",
        "no_indexed_sections",
        "no_section_content",
    ] = "resolved"
    pi_document_id: int | None = None
    pi_version: str | None = None
    pi_country_code: str | None = None
    market_verified: bool = False
    message: str = ""


class PiEvidenceScope(ContractModel):
    sections: list[ApprovedPiSectionRecord] = Field(default_factory=list)
    scope: PiScopeInfo = Field(default_factory=PiScopeInfo)
    product_names: list[str] = Field(default_factory=list)


@runtime_checkable
class StorageAdapter(Protocol):
    async def read_bytes(self, key: str) -> bytes: ...
    async def write_bytes(
        self, key: str, data: bytes, content_type: str = "application/octet-stream"
    ) -> str: ...


@runtime_checkable
class ScopedClaimsProvider(Protocol):
    async def list_claims(
        self,
        *,
        tenant_id: int,
        brand_id: int | None = None,
        molecule_id: int | None = None,
        query_texts: Sequence[str] | None = None,
    ) -> list[ExistingClaimRecord]: ...


@runtime_checkable
class ScopedEvidenceProvider(Protocol):
    async def get_pi_sections(
        self,
        *,
        tenant_id: int,
        product_id: int | None = None,
        brand_id: int | None = None,
        pi_document_id: int | None = None,
    ) -> PiEvidenceScope: ...


@dataclass(frozen=True)
class ToolContext:
    """Controlled execution context passed to every BaseTool.run()."""

    # The first five fields preserve the existing local context constructor.
    execution_id: str = ""
    storage: StoragePort | StorageAdapter | None = None
    llm: LLMAdapter | None = None
    config: dict[str, Any] = field(default_factory=dict)
    logger: logging.Logger = field(default_factory=lambda: logging.getLogger("agent_studio.tool"))

    job_id: str = ""
    tenant_id: int | None = None
    step_id: str = ""
    agent_version_id: str | None = None
    attempt: int = 1
    fencing_token: str | None = None
    claims_provider: ScopedClaimsProvider | None = None
    evidence_provider: ScopedEvidenceProvider | None = None
    trusted_documents: tuple[DocumentRef, ...] = ()
    cancellation_check: Callable[[], Awaitable[None]] | None = None
    resolve_pinned_prompt: Callable[[str], str] | None = None
    llm_for_step: Callable[[str], LLMAdapter] | None = None
    write_pi_sections: Callable[
        [str, SectionExtractionResult], Awaitable[tuple[UUID, int]]
    ] | None = None
    write_harvest_claims: Callable[
        [str, str | None, list[dict], list[dict]], Awaitable[tuple[UUID, int, int]]
    ] | None = None

    def __post_init__(self) -> None:
        if not self.execution_id and not self.job_id:
            raise TypeError("ToolContext requires an execution_id or job_id")
        if not self.job_id:
            object.__setattr__(self, "job_id", self.execution_id)
        if not self.execution_id:
            object.__setattr__(self, "execution_id", self.job_id)

    def require_storage(self) -> StoragePort | StorageAdapter:
        if self.storage is None:
            raise ToolConfigError("Tool requires storage adapter in ToolContext")
        return self.storage

    async def check_cancellation(self) -> None:
        """Tools can call this at safe yield points to cooperate with job cancellation."""
        if self.cancellation_check is not None:
            await self.cancellation_check()

    def require_llm(self) -> LLMAdapter:
        if self.llm is None:
            raise ToolConfigError("Tool requires an LLM adapter in ToolContext")
        return self.llm

    def require_claims_provider(self) -> ScopedClaimsProvider:
        if self.claims_provider is None:
            raise ToolConfigError("Tool requires claims_provider in ToolContext")
        return self.claims_provider

    def require_evidence_provider(self) -> ScopedEvidenceProvider:
        if self.evidence_provider is None:
            raise ToolConfigError("Tool requires evidence_provider in ToolContext")
        return self.evidence_provider
