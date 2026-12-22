"""Write PI workflow output to the shared CMS execution database."""

from typing import Literal
from uuid import UUID

from pydantic import ConfigDict, Field, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.section import SectionExtractionResult
from agent_studio.core.exceptions import ToolInputError
from agent_studio.tools.base import BaseTool
from agent_studio.tools.catalog.evidence_evaluator.models import EvaluatedClaimEvidence
from agent_studio.tools.catalog.output_formatter.models import OutputFormatterOutput
from agent_studio.tools.catalog.source_verifier.models import VerifiedClaim
from agent_studio.tools.context import ToolContext


class WriterConfig(ContractModel):
    destination: Literal["pi_sections"] = "pi_sections"


class WriterInput(ContractModel):
    extraction: SectionExtractionResult

    @model_validator(mode="after")
    def validate_section_ids(self) -> "WriterInput":
        ids = [section.section_id for section in self.extraction.sections]
        if len(ids) != len(set(ids)):
            raise ValueError("PI section IDs must be unique")
        return self


class PiWriteReceipt(ContractModel):
    artifact_id: UUID
    destination: Literal["pi_sections"] = "pi_sections"
    section_count: int = Field(ge=0)


class DatabaseWriter(BaseTool):
    name = "database_writer"
    version = "1.0.0"
    description = "Save a PI extraction as section rows in CMS Agent Studio."
    input_model = WriterInput
    output_model = PiWriteReceipt
    config_model = WriterConfig
    production_ready = False
    registration_status = "pending_contract_approval"

    async def run(
        self, config: WriterConfig, data: WriterInput, ctx: ToolContext
    ) -> PiWriteReceipt:
        if ctx.write_pi_sections is None or not ctx.step_id:
            raise ToolInputError("Database Writer requires a shared CMS job and step")
        artifact_id, section_count = await ctx.write_pi_sections(ctx.step_id, data.extraction)
        return PiWriteReceipt(artifact_id=artifact_id, section_count=section_count)


class HarvestSource(ContractModel):
    # The For Each output also includes fields used by other workflow steps.
    model_config = ConfigDict(extra="ignore")
    document_id: str
    source_index: int = Field(ge=0)
    verified: list[VerifiedClaim]


class HarvestWriterInput(ContractModel):
    sources: list[HarvestSource]
    evidence: list[EvaluatedClaimEvidence]
    review: OutputFormatterOutput


class HarvestWriterConfig(ContractModel):
    destination: Literal["harvest_claims"] = "harvest_claims"


class HarvestWriteReceipt(ContractModel):
    artifact_id: UUID
    destination: Literal["harvest_claims"] = "harvest_claims"
    claim_count: int = Field(ge=0)
    evidence_count: int = Field(ge=0)


class HarvestDatabaseWriter(BaseTool):
    name = "database_writer"
    version = "2.0.0"
    description = "Save verified Harvest Claims and their PI evidence as rows in CMS Agent Studio."
    input_model = HarvestWriterInput
    output_model = HarvestWriteReceipt
    config_model = HarvestWriterConfig
    production_ready = False
    registration_status = "pending_contract_approval"

    async def run(
        self, config: HarvestWriterConfig, data: HarvestWriterInput, ctx: ToolContext
    ) -> HarvestWriteReceipt:
        if ctx.write_harvest_claims is None or not ctx.step_id:
            raise ToolInputError("Database Writer requires a shared CMS job and step")

        sources = {}
        for source in data.sources:
            for claim in source.verified:
                if claim.claim_id in sources:
                    raise ToolInputError(
                        "Harvest claim IDs must identify a single source attachment"
                    )
                sources[claim.claim_id] = claim.model_dump(mode="json") | {
                    "document_id": source.document_id, "source_index": source.source_index,
                }
        assessments = {item.claim_id: item for item in data.evidence}
        if len(assessments) != len(data.evidence) or assessments.keys() != sources.keys():
            raise ToolInputError("Harvest evidence assessments must match the verified claims")
        drafts = {item.claim_id: item for item in data.review.drafts}
        if len(drafts) != len(data.review.drafts) or drafts.keys() != sources.keys():
            raise ToolInputError("Harvest draft rows must match the verified claims")
        claims = [
            source | {
                "support_status": assessments[claim_id].support_status.value,
                "draft_review": drafts[claim_id].model_dump(mode="json"),
            }
            for claim_id, source in sources.items()
        ]
        evidence = [
            item.model_dump(mode="json") | {"claim_id": claim_id, "position": index}
            for claim_id in sources
            for index, item in enumerate(assessments[claim_id].evidence, 1)
        ]
        artifact_id, claim_count, evidence_count = await ctx.write_harvest_claims(
            ctx.step_id, data.review.document_id, claims, evidence
        )
        return HarvestWriteReceipt(
            artifact_id=artifact_id, claim_count=claim_count, evidence_count=evidence_count
        )
