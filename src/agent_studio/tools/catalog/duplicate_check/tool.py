"""`duplicate_check` BaseTool implementation."""

from __future__ import annotations

import asyncio

from agent_studio.tools.catalog import CatalogTool
from agent_studio.tools.catalog.duplicate_check.analyzer import analyze_duplicates
from agent_studio.tools.catalog.duplicate_check.models import (
    DuplicateCheckConfig,
    DuplicateCheckInput,
    DuplicateCheckOutput,
)
from agent_studio.tools.context import ExistingClaimRecord, ToolContext


async def run_duplicate_check(
    config: DuplicateCheckConfig,
    data: DuplicateCheckInput,
    ctx: ToolContext,
) -> DuplicateCheckOutput:
    """Run duplicate & conflict checks using explicit existing_claims or ScopedClaimsProvider."""
    notes: list[str] = []
    existing: list[ExistingClaimRecord] = []

    backend = "in_memory_cms_guards"
    if data.existing_claims is not None:
        existing = data.existing_claims
        notes.append("Compared against explicitly provided existing_claims collection.")
        notes.append(
            "Similarity uses CMS in-memory Jaccard + semantic/quantity guards (not "
            "PostgreSQL pg_trgm)."
        )
    elif ctx.claims_provider is not None:
        existing = await ctx.claims_provider.list_claims(
            tenant_id=ctx.tenant_id,
            brand_id=data.brand_id,
            molecule_id=data.molecule_id,
            query_texts=[c.claim_text for c in data.claims],
        )
        backend = getattr(ctx.claims_provider, "backend_name", "in_memory_cms_guards")
        notes.append(f"Compared against tenant-scoped claims_provider ({backend}).")
    else:
        notes.append(
            "No existing_claims or claims_provider supplied; performed in-run duplicate check only."
        )
        notes.append(
            "Similarity uses CMS in-memory Jaccard + semantic/quantity guards (not "
            "PostgreSQL pg_trgm)."
        )

    results, conflicts = await asyncio.to_thread(
        analyze_duplicates,
        data.claims,
        existing,
        config,
        tenant_id=ctx.tenant_id,
    )
    dup_count = sum(1 for item in results if item.status != "none")
    return DuplicateCheckOutput(
        results=results,
        duplicate_count=dup_count,
        conflicts=conflicts,
        similarity_backend=backend,
        notes=notes,
    )


class DuplicateCheckTool(CatalogTool):
    """Find duplicates and conflicts using quantity and polarity guards."""

    name = "duplicate_check"
    version = "1.0.0"
    description = "Check candidate claims for exact, normalized, semantic, and in-run duplicates"
    input_model = DuplicateCheckInput
    output_model = DuplicateCheckOutput
    config_model = DuplicateCheckConfig
    uses_llm = False

    async def run(
        self, config: DuplicateCheckConfig, data: DuplicateCheckInput, ctx: ToolContext
    ) -> DuplicateCheckOutput:
        return await run_duplicate_check(config, data, ctx)


class DuplicateCheckV1_1Tool(DuplicateCheckTool):
    """Duplicate check v1.1.0 with refined touching-age-bound and interval-subset conflict checks."""

    version = "1.1.0"
