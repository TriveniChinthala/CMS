"""Isolated orchestration adapters for a material's authorized PDF attachments."""

import re
from dataclasses import replace
from typing import Literal

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import BlockType, DocumentRef
from agent_studio.core.exceptions import RetryableError, StorageError, ToolInputError
from agent_studio.runtime.executor import execute_tool
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.tools.base import BaseTool
from agent_studio.tools.catalog.chunker.models import ChunkerConfig
from agent_studio.tools.catalog.claim_finder.models import ClaimCandidate, ClaimFinderConfig
from agent_studio.tools.catalog.duplicate_check.models import (
    CandidateClaimForDuplicate,
    DuplicateCheckOutput,
)
from agent_studio.tools.catalog.evidence_evaluator.models import (
    ClaimForEvidence,
    EvidenceEvaluatorOutput,
)
from agent_studio.tools.catalog.human_approval.models import HumanApprovalOutput
from agent_studio.tools.catalog.output_formatter.models import (
    ClaimDraftSourceInput,
    FormattedClaimDraft,
)
from agent_studio.tools.catalog.safety_check.models import SafetyCheckOutput
from agent_studio.tools.catalog.source_verifier.models import FlaggedClaim
from agent_studio.tools.context import ApprovedPiSectionRecord, ToolContext
from agent_studio.tools.document.pdf_extraction.canonical_v2_models import (
    PdfExtractConfig,
    PdfExtractOutput,
)
from agent_studio.tools.pharma.coverage_validation.canonical_models import CoverageValidatorOutput

HARVEST_READ = ("harvest_read_documents", "0.1.0")
HARVEST_GROUND = ("harvest_ground_claims", "0.1.0")
HARVEST_REVIEW = ("harvest_review_drafts", "0.1.0")
HARVEST_CANDIDATE_PINS = frozenset((HARVEST_READ, HARVEST_GROUND, HARVEST_REVIEW))
HARVEST_RELEASE_PINS = HARVEST_CANDIDATE_PINS | {
    ("evidence_evaluator", "1.0.0"), ("duplicate_check", "1.0.0"), ("human_approval", "1.0.0"),
}


class SelectedPi(ContractModel):
    reference_id: int = Field(gt=0)
    revision: str = Field(min_length=1)
    section_ids: list[int] = Field(min_length=1, max_length=100)

    @model_validator(mode="after")
    def _unique_sections(self):
        if len(set(self.section_ids)) != len(self.section_ids) or min(self.section_ids) < 1:
            raise ValueError("Selected PI sections require unique positive IDs")
        return self


class HarvestScope(ContractModel):
    tenant_id: int = Field(gt=0)
    cms_material_id: int = Field(gt=0)
    cms_material_revision_id: int = Field(gt=0)
    brand_id: int = Field(gt=0)
    molecule_id: int = Field(gt=0)
    indication_id: int | None = Field(default=None, gt=0)
    selected_pi: SelectedPi
    material_title: str | None = None
    metadata_field_names: list[str] = Field(default_factory=list)
    linked_claim_ids: list[int] = Field(default_factory=list)
    known_product_names: list[str] = Field(default_factory=list)


class ReadHarvestInput(ContractModel):
    documents: list[DocumentRef] = Field(min_length=1, max_length=8)
    scope: HarvestScope


class ReadHarvestConfig(ContractModel):
    reader: PdfExtractConfig = Field(default_factory=lambda: PdfExtractConfig(max_pages=40))


class SourceIdentity(ContractModel):
    source_index: int = Field(ge=0)
    document_id: str
    revision: str
    sha256: str


class ReadSource(ContractModel):
    identity: SourceIdentity
    pdf: PdfExtractOutput | None = None
    safety: SafetyCheckOutput | None = None
    issue: Literal["source_unavailable_or_changed", "source_not_a_readable_pdf"] | None = None


class ReadHarvestOutput(ContractModel):
    scope: HarvestScope
    sources: list[ReadSource]


class GroundHarvestConfig(ContractModel):
    chunker: ChunkerConfig = Field(default_factory=ChunkerConfig)
    finder: ClaimFinderConfig = Field(default_factory=ClaimFinderConfig)

    @model_validator(mode="after")
    def _check_chunk_bound(self):
        if self.chunker.max_tokens > self.finder.max_chunk_tokens:
            raise ValueError("The finder must accept the existing chunk boundaries unchanged")
        return self


class SourceReview(ContractModel):
    identity: SourceIdentity
    coverage: CoverageValidatorOutput | None = None
    safety: SafetyCheckOutput | None = None
    source_issue: str | None = None
    extraction_warnings: list[str] = Field(default_factory=list)
    claim_warnings: list[str] = Field(default_factory=list)
    rejected_model_candidates: list[dict] = Field(default_factory=list)
    excluded_claim_ids: list[str] = Field(default_factory=list)


class GroundedClaim(ContractModel):
    source: SourceIdentity
    candidate: ClaimCandidate
    verification: FlaggedClaim | None = None
    table_block_ids: list[str] = Field(default_factory=list)


class GroundHarvestOutput(ContractModel):
    scope: HarvestScope
    sources: list[SourceReview]
    proposals: list[GroundedClaim]
    evidence_claims: list[ClaimForEvidence]
    duplicate_claims: list[CandidateClaimForDuplicate]
    pi_sections: list[ApprovedPiSectionRecord]
    pi_issue: str | None = None


class ReviewHarvestInput(ContractModel):
    grounding: GroundHarvestOutput
    evidence: EvidenceEvaluatorOutput
    duplicates: DuplicateCheckOutput
    # Recorded Human Approval step output (policy C4). Absent: drafts stay pending.
    # The CMS importer independently requires an APPROVED task on the job, so a
    # workflow cannot supply its own approval here to make drafts importable.
    approval: HumanApprovalOutput | None = None


class HarvestReviewOutput(ContractModel):
    scope: HarvestScope
    sources: list[SourceReview]
    proposals: list[GroundedClaim]
    evidence: EvidenceEvaluatorOutput
    duplicates: DuplicateCheckOutput
    pi_issue: str | None
    complete: bool
    drafts: list[FormattedClaimDraft]
    review_required: Literal[True] = True
    overall_eligibility: Literal["eligible", "pending", "blocked"]
    status: Literal["draft_payload_only"] = "draft_payload_only"
    import_executed: Literal[False] = False


class HarvestAdapter(BaseTool):
    production_ready = False
    registration_status = "pending_contract_approval"
    timeout_seconds = 900.0

    def __init__(self, registry: ToolRegistry):
        self.registry = registry

    async def invoke_catalog(
        self, pin: tuple[str, str], inputs: dict, ctx: ToolContext, config=None
    ):
        await ctx.check_cancellation()
        return await execute_tool(self.registry, *pin, inputs, replace(ctx, config=config or {}))


class ReadHarvestDocuments(HarvestAdapter):
    name, version = HARVEST_READ
    description = "Read and screen the authorized immutable PDFs associated with one material"
    input_model = ReadHarvestInput
    output_model = ReadHarvestOutput
    config_model = ReadHarvestConfig

    async def run(
        self, config: ReadHarvestConfig, data: ReadHarvestInput, ctx: ToolContext
    ) -> ReadHarvestOutput:
        scope = data.scope
        if ctx.tenant_id != scope.tenant_id or len(data.documents) != len(ctx.trusted_documents):
            raise ToolInputError("Harvest requires the exact tenant-authorized attachment set")
        if len({ref.object_key for ref in data.documents}) != len(data.documents) or any(
            ref not in ctx.trusted_documents
            or ref.document_id != str(scope.cms_material_id)
            or ref.version_id != str(scope.cms_material_revision_id)
            or not re.fullmatch(r"[a-f0-9]{64}", ref.sha256 or "")
            for ref in data.documents
        ):
            raise ToolInputError("Harvest received an unbound, duplicate or unpinned attachment")
        sources = []
        for index, ref in enumerate(data.documents):
            identity = SourceIdentity(
                source_index=index,
                document_id=ref.document_id,
                revision=ref.version_id,
                sha256=ref.sha256,
            )
            try:
                pdf = await self.invoke_catalog(
                    ("pdf_extract", "2.0.0"),
                    {"document": ref.model_dump(mode="json")},
                    ctx,
                    config.reader.model_dump(),
                )
            except RetryableError:
                raise
            except StorageError:
                sources.append(ReadSource(identity=identity, issue="source_unavailable_or_changed"))
                continue
            except ToolInputError:
                sources.append(ReadSource(identity=identity, issue="source_not_a_readable_pdf"))
                continue
            safety = await self.invoke_catalog(
                ("safety_check", "1.0.0"),
                {"document": pdf.document.model_dump(mode="json")},
                ctx,
            )
            sources.append(ReadSource(identity=identity, pdf=pdf, safety=safety))
        return ReadHarvestOutput(scope=scope, sources=sources)


async def _approved_pi(
    scope: HarvestScope, ctx: ToolContext
) -> tuple[list[ApprovedPiSectionRecord], str | None]:
    await ctx.check_cancellation()
    if ctx.evidence_provider is None:
        return [], "selected_pi_provider_unavailable"
    selected = scope.selected_pi
    result = await ctx.evidence_provider.get_pi_sections(
        tenant_id=ctx.tenant_id,
        brand_id=scope.brand_id,
        pi_document_id=selected.reference_id,
    )
    if result.scope.status != "resolved" or (
        result.scope.pi_document_id,
        result.scope.pi_version,
        result.scope.market_verified,
    ) != (selected.reference_id, selected.revision, True):
        return [], "selected_pi_scope_not_verified"
    wanted = set(selected.section_ids)
    sections = [record for record in result.sections if record.pi_section_id in wanted]
    if (
        len(sections) != len(wanted)
        or {record.pi_section_id for record in sections} != wanted
        or any(
            (record.pi_document_id, record.pi_version) != (selected.reference_id, selected.revision)
            or not record.market_verified
            or not record.has_content
            or not (record.content and record.content.strip())
            for record in sections
        )
    ):
        return [], "selected_pi_sections_unavailable_or_unverified"
    return sections, None


class GroundHarvestClaims(HarvestAdapter):
    name, version = HARVEST_GROUND
    description = "Chunk, extract and verify candidate claims independently for each attachment"
    input_model = ReadHarvestOutput
    output_model = GroundHarvestOutput
    config_model = GroundHarvestConfig
    uses_llm = True

    async def run(
        self, config: GroundHarvestConfig, data: ReadHarvestOutput, ctx: ToolContext
    ) -> GroundHarvestOutput:
        if data.scope.tenant_id != ctx.tenant_id:
            raise ToolInputError("Harvest claim extraction requires the authorized tenant scope")
        pi, pi_issue = await _approved_pi(data.scope, ctx)
        reviews = []
        proposals = []
        for source in data.sources:
            review = SourceReview(
                identity=source.identity, safety=source.safety, source_issue=source.issue
            )
            reviews.append(review)
            if source.pdf is None:
                continue
            doc = source.pdf.document.model_dump(mode="json")
            review.extraction_warnings = [warning.code for warning in source.pdf.document.warnings]
            if source.safety is None or not source.safety.safe:
                review.source_issue = "source_safety_review_required"
                continue
            chunks = await self.invoke_catalog(
                ("chunker", "1.0.0"),
                {"document": doc},
                ctx,
                config.chunker.model_dump(),
            )
            found = await self.invoke_catalog(
                ("claim_finder", "1.0.0"),
                {
                    "document_id": source.identity.document_id,
                    "chunks": [chunk.model_dump(mode="json") for chunk in chunks.chunks],
                },
                ctx,
                config.finder.model_dump(),
            )
            review.claim_warnings = [*chunks.warnings, *found.warnings]
            review.rejected_model_candidates = [
                diagnostic.model_dump(mode="json") for diagnostic in found.rejected_candidates
            ]
            processed = chunks.chunks[: found.chunks_processed]
            review.coverage = await self.invoke_catalog(
                ("coverage_validator", "1.0.0"),
                {
                    "document_id": source.identity.document_id,
                    "page_count": source.pdf.total_pages,
                    "processed_pages": sorted(
                        {page for chunk in processed for page in chunk.pages}
                    ),
                    "truncated": source.pdf.truncated,
                    "chunks": [
                        {
                            "chunk_index": chunk.chunk_index,
                            "pages": chunk.pages,
                            "status": "complete" if index < len(processed) else "skipped",
                        }
                        for index, chunk in enumerate(chunks.chunks)
                    ],
                },
                ctx,
            )
            if found.chunks_processed != len(chunks.chunks):
                review.source_issue = "incomplete_chunk_processing"
            identified = [
                claim.model_copy(
                    # A source block and its quote can support multiple candidate texts.
                    update={
                        "claim_id": f"src-{source.identity.source_index}-{index}-{claim.claim_id}"
                    }
                )
                for index, claim in enumerate(found.claims, start=1)
            ]
            review.excluded_claim_ids = [
                claim.claim_id for claim in identified if claim.disposition == "excluded"
            ]
            candidates = [claim for claim in identified if claim.disposition != "excluded"]
            verified = await self.invoke_catalog(
                ("source_verifier", "1.0.0"),
                {
                    "document": doc,
                    "claims": [claim.model_dump(mode="json") for claim in candidates],
                },
                ctx,
            )
            flags = {claim.claim_id: claim for claim in verified.flagged}
            passed = {claim.claim_id for claim in verified.verified}
            table_ids = {
                block.block_id
                for page in source.pdf.document.pages
                for block in page.blocks
                if block.type == BlockType.TABLE or block.table_rows
            }
            for claim in candidates:
                if claim.claim_id not in passed and claim.claim_id not in flags:
                    raise ToolInputError("Claim is missing its source verification outcome")
                proposals.append(
                    GroundedClaim(
                        source=source.identity,
                        candidate=claim,
                        verification=flags.get(claim.claim_id),
                        table_block_ids=[bid for bid in claim.source_block_ids if bid in table_ids],
                    )
                )

        eligible = [item.candidate for item in proposals if item.verification is None]
        return GroundHarvestOutput(
            scope=data.scope,
            sources=reviews,
            proposals=proposals,
            pi_sections=pi,
            pi_issue=pi_issue,
            evidence_claims=[
                ClaimForEvidence(
                    claim_id=c.claim_id,
                    claim_text=c.claim_text,
                    claim_type=c.claim_type,
                    source_quote=c.source_quote,
                )
                for c in eligible
            ],
            duplicate_claims=[
                CandidateClaimForDuplicate(
                    claim_id=c.claim_id,
                    claim_text=c.claim_text,
                    claim_type=c.claim_type,
                    page_number=c.page_number,
                    source_block_ids=c.source_block_ids,
                    source_quote=c.source_quote,
                    source_context=c.source_context,
                    brand_id=data.scope.brand_id,
                    molecule_id=data.scope.molecule_id,
                )
                for c in eligible
            ],
        )


class PrepareHarvestReview(HarvestAdapter):
    name, version = HARVEST_REVIEW
    description = "Prepare CMS-shaped claim drafts and attach verified source identity for review"
    input_model = ReviewHarvestInput
    output_model = HarvestReviewOutput

    async def run(
        self, config: None, data: ReviewHarvestInput, ctx: ToolContext
    ) -> HarvestReviewOutput:
        grounding = data.grounding
        if grounding.scope.tenant_id != ctx.tenant_id:
            raise ToolInputError("Harvest review requires the authorized tenant scope")
        complete = bool(grounding.sources) and all(
            source.source_issue is None and source.coverage is not None and source.coverage.complete
            for source in grounding.sources
        )
        drafts = []
        proposals = {item.candidate.claim_id: item for item in grounding.proposals}
        if proposals:
            scope = grounding.scope
            flagged = [
                item.verification.model_dump(mode="json")
                for item in proposals.values()
                if item.verification is not None
            ]
            formatted = await self.invoke_catalog(
                ("output_formatter", "1.0.0"),
                {
                    "document_id": str(scope.cms_material_id),
                    "brand_id": scope.brand_id,
                    "molecule_id": scope.molecule_id,
                    "indication_id": scope.indication_id,
                    "claims": [
                        ClaimDraftSourceInput(
                            claim_id=c.claim_id,
                            claim_text=c.claim_text,
                            claim_type=c.claim_type,
                            page_number=c.page_number,
                            source_block_ids=c.source_block_ids,
                            source_quote=c.source_quote,
                            source_kind=c.source_kind,
                            verification_status="flagged" if item.verification else "verified",
                        ).model_dump(mode="json")
                        for item in proposals.values()
                        for c in (item.candidate,)
                    ],
                    "flagged_claims": flagged,
                    "evidence_results": [
                        row.model_dump(mode="json") for row in data.evidence.results
                    ],
                    "duplicate_results": [
                        row.model_dump(mode="json") for row in data.duplicates.results
                    ],
                    "duplicate_conflicts": [
                        row.model_dump(mode="json") for row in data.duplicates.conflicts
                    ],
                    "coverage_result": {"complete": complete},
                    "approval_result": (
                        data.approval.model_dump(mode="json")
                        if data.approval is not None and data.approval.status == "decided"
                        else None
                    ),
                    "safety_result": {
                        "safe": all(
                            source.safety is None or source.safety.safe
                            for source in grounding.sources
                        ),
                        "flags": [
                            f.model_dump(mode="json")
                            for s in grounding.sources
                            if s.safety
                            for f in s.safety.flags
                        ],
                    },
                },
                ctx,
            )
            for draft in formatted.drafts:
                item = proposals[draft.claim_id]
                drafts.append(
                    draft.model_copy(
                        update={
                            "source_provenance": {
                                **draft.source_provenance,
                                **item.source.model_dump(mode="json"),
                                "model_context_unverified": item.candidate.source_context,
                                "table_block_ids": item.table_block_ids,
                            },
                        }
                    )
                )
        return HarvestReviewOutput(
            scope=grounding.scope,
            sources=grounding.sources,
            proposals=grounding.proposals,
            evidence=data.evidence,
            duplicates=data.duplicates,
            pi_issue=grounding.pi_issue,
            complete=complete,
            drafts=drafts,
            overall_eligibility="blocked"
            if not complete
            or (drafts and all(draft.import_eligibility == "blocked" for draft in drafts))
            # Eligible when complete and at least one draft is eligible (after approved
            # human_approval); blocked drafts remain individually unselectable in CMS.
            else "eligible"
            if drafts and any(draft.import_eligibility == "eligible" for draft in drafts)
            else "pending",
        )
