"""Check a PI Agent result and prepare a read-only CMS review projection."""

from collections import Counter
from typing import Annotated, Literal

from pydantic import Field, ValidationError, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import NormalizedDocument
from agent_studio.contracts.section import Section, SectionExtractionResult, SectionTaxonomy
from agent_studio.core.exceptions import WorkflowSpecError
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.tools.base import ToolContext
from agent_studio.tools.pharma.output_validation.pi_checks import run_pi_checks, table_block_ids
from agent_studio.tools.pharma.output_validation.pi_result import PiResultValidationOutput
from agent_studio.tools.pharma.section_extraction.layout_splitter import char_count

# CMS ReviewedPiSection route and Zod count/UTF-16 string length limits.
_MAX_IMPORT_SECTIONS = 60
_MAX_SECTION_NAME = 200
_MAX_SECTION_CODE = 40
_MAX_SECTION_CONTENT = 500_000


class _PiSource(ContractModel):
    document: NormalizedDocument
    revision: str | None
    sha256: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")] | None
    total_pages: int = Field(ge=0)
    extracted_pages: int = Field(ge=0)
    truncated: bool

    @model_validator(mode="after")
    def _check_page_evidence(self) -> "_PiSource":
        numbers = [page.page_number for page in self.document.pages]
        if (
            self.extracted_pages != len(numbers)
            or self.extracted_pages > self.total_pages
            or len(set(numbers)) != len(numbers)
            or any(number > self.total_pages for number in numbers)
        ):
            raise ValueError("PI source page details are inconsistent")
        return self


class _ReviewPolicy(ContractModel):
    taxonomy: SectionTaxonomy
    required_section_codes: list[str]


class _PiAgentResult(SectionExtractionResult):
    source: _PiSource
    review_policy: _ReviewPolicy
    overall_eligibility: Literal["pending"]
    pi_validation: PiResultValidationOutput | None = None

    @model_validator(mode="after")
    def _check_source_identity(self) -> "_PiAgentResult":
        if self.document_id != self.source.document.document_id:
            raise ValueError("PI result and PDF evidence refer to different documents")
        return self


def _section_draft(
    section: Section, source_index: int, table_ids: set[str], reasons: list[str], duplicate: bool
) -> dict:
    name = section.title.strip()
    code = (section.section_number or "").strip() or None
    if not name or char_count(name) > _MAX_SECTION_NAME:
        reasons.append("cms_section_name_out_of_limits")
    if code and char_count(code) > _MAX_SECTION_CODE:
        reasons.append("cms_section_code_out_of_limits")
    if char_count(section.content) > _MAX_SECTION_CONTENT:
        reasons.append("cms_section_content_out_of_limits")
    if duplicate:
        reasons.append("cms_duplicate_section_name")
    if not section.content.strip():
        reasons.append("empty_section_content")
    if section.review_required and not section.review_reasons:
        reasons.append("extractor_review_required")
    return {
        "source_index": source_index,
        "section_id": section.section_id,
        "section_number": section.section_number,
        "taxonomy_code": section.taxonomy_code,
        "page_start": section.page_start,
        "page_end": section.page_end,
        "source_block_ids": section.source_block_ids,
        "table_block_ids": [key for key in section.source_block_ids if key in table_ids],
        "review_required": True,
        "review_reasons": list(dict.fromkeys([*section.review_reasons, *reasons])),
        "reviewed_section_preview": {
            "section_name": name,
            "section_code": code,
            "content": section.content,
        },
    }


async def prepare_pi_review(result: dict, registry: ToolRegistry) -> dict:
    """Validate the published result and derive editable PI drafts without CMS writes."""
    try:
        pi = _PiAgentResult.model_validate(result)
    except ValidationError:
        raise WorkflowSpecError("Invalid canonical PI Agent result envelope") from None

    source = pi.source
    document = source.document
    taxonomy = pi.review_policy.taxonomy
    extraction = SectionExtractionResult.model_validate(
        pi.model_dump(include=set(SectionExtractionResult.model_fields))
    )
    coverage, validation = await run_pi_checks(
        registry,
        ToolContext(execution_id=pi.document_id),
        document,
        extraction,
        taxonomy,
        pi.review_policy.required_section_codes,
        source.total_pages,
        source.truncated,
    )
    table_ids = table_block_ids(document)
    issues_by_section: dict[str, list[str]] = {}
    for issue in validation.issues:
        if issue.ref is not None:
            issues_by_section.setdefault(issue.ref, []).append(issue.code)
    names = Counter(section.title.strip().lower() for section in pi.sections)
    drafts = [
        _section_draft(
            section,
            index,
            table_ids,
            issues_by_section.get(section.section_id, []).copy(),
            names[section.title.strip().lower()] > 1,
        )
        for index, section in enumerate(pi.sections)
    ]
    preview = {
        "document_id": pi.document_id,
        "revision": source.revision,
        "sha256": source.sha256,
        "taxonomy_id": pi.taxonomy_id,
        "taxonomy_version": pi.taxonomy_version,
        "required_section_codes": pi.review_policy.required_section_codes,
        "overall_eligibility": "pending",
        "review_required": True,
        "coverage": coverage.model_dump(mode="json"),
        "validation": validation.model_dump(mode="json"),
        "taxonomy_matches_policy": (pi.taxonomy_id, pi.taxonomy_version)
        == (taxonomy.taxonomy_id, taxonomy.version),
        "warnings": {
            "pdf": [warning.model_dump(mode="json") for warning in document.warnings],
            "sections": [warning.model_dump(mode="json") for warning in pi.warnings],
        },
        "unassigned_block_ids": pi.unassigned_block_ids,
        "cms_selection_limit": _MAX_IMPORT_SECTIONS,
        "drafts": drafts,
    }
    if pi.pi_validation is not None:
        preview["worker_validation"] = pi.pi_validation.model_dump(mode="json")
    return preview
