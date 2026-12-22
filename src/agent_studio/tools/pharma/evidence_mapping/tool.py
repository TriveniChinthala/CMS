import json
from importlib.resources import files

from pydantic import Field, ValidationError

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.evidence import ClaimEvidence, EvidenceItem, SupportStatus
from agent_studio.contracts.section import Section
from agent_studio.core.exceptions import ToolInputError, ToolOutputError
from agent_studio.ports.llm import LLMRequest
from agent_studio.tools.base import Tool, ToolContext
from agent_studio.tools.pharma.evidence_mapping.schemas import EvidenceMapInput, EvidenceMapOutput


class _Config(ContractModel):
    model_alias: str = Field(default="default-large", min_length=1)
    max_tokens: int = Field(default=2000, ge=1, le=8192)


class _Citation(ContractModel):
    section_id: str = Field(min_length=1)
    quote: str = Field(min_length=1)


class _Assessment(ContractModel):
    support_status: SupportStatus
    evidence: list[_Citation] = Field(default_factory=list)
    qualifier_notes: list[str] = Field(default_factory=list)


def _ground_assessment(
    claim_id: str, assessment: _Assessment, sections: dict[str, Section]
) -> ClaimEvidence:
    verified: dict[tuple[str, str], EvidenceItem] = {}
    rejected = False
    for citation in assessment.evidence:
        section = sections.get(citation.section_id)
        if section is None or not citation.quote.strip() or citation.quote not in section.content:
            rejected = True
            continue

        # Section-level metadata cannot locate a quote on an individual page or block.
        verified[citation.section_id, citation.quote] = EvidenceItem(
            section_id=citation.section_id,
            quote=citation.quote,
            page_number=section.page_start if section.page_start == section.page_end else None,
            source_block_ids=section.source_block_ids if len(section.source_block_ids) == 1 else [],
        )

    status, notes = assessment.support_status, assessment.qualifier_notes
    if rejected or (not verified and status != SupportStatus.INSUFFICIENT_EVIDENCE):
        status = SupportStatus.INSUFFICIENT_EVIDENCE
        notes = ["The model assessment lacked verifiable citations"]
    return ClaimEvidence(
        claim_id=claim_id,
        support_status=status,
        evidence=list(verified.values()),
        qualifier_notes=notes,
    )


class EvidenceMap(Tool):
    name = "evidence.map"
    version = "1.0.0"
    description = "Assess candidate claims against verifiable reference PI quotes"
    input_schema = EvidenceMapInput
    output_schema = EvidenceMapOutput
    config_schema = _Config
    uses_llm = True

    async def execute(self, inputs: EvidenceMapInput, context: ToolContext) -> EvidenceMapOutput:
        try:
            config = _Config.model_validate(context.config)
        except ValidationError as exc:
            raise ToolInputError(f"Invalid evidence.map configuration: {exc}") from exc

        if len({claim.claim_id for claim in inputs.claims}) != len(inputs.claims):
            raise ToolInputError("Evidence mapping requires unique claim IDs")
        sections = {section.section_id: section for section in inputs.sections}
        if len(sections) != len(inputs.sections):
            raise ToolInputError("Evidence mapping requires unique PI section IDs")
        sections = {
            section_id: section
            for section_id, section in sections.items()
            if section.content.strip()
        }
        if not inputs.claims or not sections:
            return EvidenceMapOutput(
                results=[
                    ClaimEvidence(
                        claim_id=claim.claim_id,
                        support_status=SupportStatus.INSUFFICIENT_EVIDENCE,
                        qualifier_notes=["No reference PI text was supplied"],
                    )
                    for claim in inputs.claims
                ]
            )

        llm = context.require_llm()
        instructions = files(__package__).joinpath("prompts", "v1.txt").read_text(encoding="utf-8")
        output_schema = _Assessment.model_json_schema()
        references = [
            {"section_id": section.section_id, "title": section.title, "content": section.content}
            for section in sections.values()
        ]
        results = []
        for claim in inputs.claims:
            response = await llm.generate(
                LLMRequest(
                    model_alias=config.model_alias,
                    instructions=instructions,
                    untrusted_data=json.dumps(
                        {
                            "claim": claim.model_dump(
                                include={"claim_text", "claim_type", "source_quote"}, mode="json"
                            ),
                            "sections": references,
                        },
                        ensure_ascii=False,
                    ),
                    output_schema=output_schema,
                    max_tokens=config.max_tokens,
                )
            )
            try:
                assessment = (
                    _Assessment.model_validate(response.parsed)
                    if response.parsed is not None
                    else _Assessment.model_validate_json(response.text)
                )
            except ValidationError as exc:
                raise ToolOutputError(
                    f"Invalid evidence model response for claim {claim.claim_id!r}"
                ) from exc
            results.append(_ground_assessment(claim.claim_id, assessment, sections))

        return EvidenceMapOutput(results=results)
