"""Isolated canonical candidate for validating an extracted PI result."""

from typing import Annotated, Literal

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import BlockType, DocumentWarning, NormalizedDocument
from agent_studio.contracts.section import SectionExtractionResult, SectionTaxonomy
from agent_studio.contracts.validation import Severity, ValidationIssue
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.tools.base import BaseTool, ToolContext
from agent_studio.tools.pharma.coverage_validation.canonical_models import (
    CoverageValidatorConfig,
    CoverageValidatorOutput,
)
from agent_studio.tools.pharma.output_validation.pi_checks import run_pi_checks, table_block_ids

Sha256 = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


class PiSourceIdentity(ContractModel):
    document_id: str = Field(min_length=1)
    revision: str | None
    sha256: Sha256 | None


class PiExtractionCompleteness(ContractModel):
    total_pages: int = Field(ge=0)
    extracted_pages: int = Field(ge=0)
    truncated: bool


class PiResultValidationInput(ContractModel):
    source: NormalizedDocument
    extraction: SectionExtractionResult
    taxonomy: SectionTaxonomy
    required_section_codes: list[str]
    source_identity: PiSourceIdentity
    completeness: PiExtractionCompleteness
    observed_source: PiSourceIdentity | None = None
    extraction_warnings: list[DocumentWarning] = Field(default_factory=list)
    table_references: dict[str, list[str]] | None = None


class PiResultValidationConfig(ContractModel):
    coverage: CoverageValidatorConfig = Field(default_factory=CoverageValidatorConfig)


class PiStructuralValidation(ContractModel):
    passed: bool
    issues: list[ValidationIssue]

    @model_validator(mode="after")
    def _check_passed(self) -> "PiStructuralValidation":
        if self.passed == any(issue.severity == Severity.ERROR for issue in self.issues):
            raise ValueError("PI structural status disagrees with its issues")
        return self


class PiSourceValidation(ContractModel):
    status: Literal["verified", "unverified", "mismatch"]
    declared: PiSourceIdentity
    observed: PiSourceIdentity | None


class PiExtractionWarnings(ContractModel):
    document: list[DocumentWarning]
    sections: list[DocumentWarning]
    reader: list[DocumentWarning]


class PiSectionReview(ContractModel):
    source_index: int = Field(ge=0)
    section_id: str
    reasons: list[str]


class PiResultValidationOutput(ContractModel):
    document_id: str
    taxonomy_id: str
    taxonomy_version: str
    completeness: PiExtractionCompleteness
    source_check: PiSourceValidation
    structural: PiStructuralValidation
    coverage: CoverageValidatorOutput
    warnings: PiExtractionWarnings
    section_review: list[PiSectionReview]
    review_reasons: list[str]
    unassigned_block_ids: list[str]
    table_block_ids: dict[str, list[str]]
    validated: bool
    review_required: Literal[True] = True
    overall_eligibility: Literal["pending"] = "pending"

    @model_validator(mode="after")
    def _check_validated(self) -> "PiResultValidationOutput":
        if self.validated != _validated(self.structural, self.coverage, self.source_check):
            raise ValueError("PI validation status disagrees with its evidence")
        return self


def _validated(
    structural: PiStructuralValidation,
    coverage: CoverageValidatorOutput,
    source: PiSourceValidation,
) -> bool:
    return (
        structural.passed
        and coverage.complete
        and not coverage.truncated
        and source.status == "verified"
    )


def _source_check(data: PiResultValidationInput, ctx: ToolContext) -> PiSourceValidation:
    declared = data.source_identity
    observed = data.observed_source
    trusted = [ref for ref in ctx.trusted_documents if ref.document_id == declared.document_id]
    comparable = [
        ref
        for ref in trusted
        if ref.version_id == declared.revision
        and (ref.sha256 is None or declared.sha256 is None or ref.sha256 == declared.sha256)
    ]
    matches = any(
        declared.sha256 is not None and declared.sha256 == ref.sha256 for ref in comparable
    )
    conflict = (
        declared.document_id != data.source.document_id
        or declared.document_id != data.extraction.document_id
        or (bool(ctx.trusted_documents) and not comparable)
        or (
            observed is not None
            and (
                observed.document_id != declared.document_id
                or observed.revision != declared.revision
                or (
                    observed.sha256 is not None
                    and declared.sha256 is not None
                    and observed.sha256 != declared.sha256
                )
            )
        )
    )
    return PiSourceValidation(
        status="mismatch" if conflict else "verified" if matches else "unverified",
        declared=declared,
        observed=observed,
    )


def _check_structure(
    data: PiResultValidationInput,
    source: PiSourceValidation,
    issues: list[ValidationIssue],
) -> dict[str, list[str]]:
    def report(code: str, message: str, ref: str | None = None) -> None:
        issues.append(ValidationIssue(severity=Severity.ERROR, code=code, message=message, ref=ref))

    if source.status == "mismatch":
        report(
            "pi_source_identity_mismatch", "PI source disagrees with trusted or observed evidence"
        )
    if (data.extraction.taxonomy_id, data.extraction.taxonomy_version) != (
        data.taxonomy.taxonomy_id,
        data.taxonomy.version,
    ):
        report("pi_taxonomy_mismatch", "PI result does not match the configured taxonomy")
    pages = [page.page_number for page in data.source.pages]
    evidence = data.completeness
    if (
        evidence.total_pages == 0
        or evidence.extracted_pages != len(pages)
        or len(pages) != len(set(pages))
        or any(page > evidence.total_pages for page in pages)
    ):
        report("pi_page_evidence_mismatch", "The retained pages disagree with extraction counters")
    taxonomy_codes = {entry.code for entry in data.taxonomy.entries}
    retained = set(data.source.reading_order) - {
        block.block_id
        for page in data.source.pages
        for block in page.blocks
        if block.type in {BlockType.HEADER, BlockType.FOOTER}
    }
    tables = table_block_ids(data.source) & retained
    assigned = set()
    references = {}
    for section in data.extraction.sections:
        assigned.update(section.source_block_ids)
        references[section.section_id] = [key for key in section.source_block_ids if key in tables]
        if (
            taxonomy_codes
            and section.taxonomy_code is not None
            and section.taxonomy_code not in taxonomy_codes
        ):
            report(
                "pi_unknown_taxonomy_code",
                "Section uses an unknown taxonomy code",
                section.section_id,
            )
    unassigned = data.extraction.unassigned_block_ids
    if (
        len(unassigned) != len(set(unassigned))
        or set(unassigned) & assigned
        or set(unassigned) - retained
    ):
        report(
            "pi_invalid_unassigned_blocks", "Unassigned blocks must be unique, retained, and unused"
        )
    if retained - assigned - set(unassigned):
        report(
            "pi_unaccounted_source_blocks",
            "Retained blocks are neither cited nor marked unassigned",
        )
    for section_id, ids in (data.table_references or {}).items():
        if references.get(section_id) != ids:
            report(
                "pi_invalid_table_references",
                "Table references disagree with source blocks",
                section_id,
            )
    return references


class PiResultValidatorTool(BaseTool):
    name = "pi_result_validator"
    version = "1.0.0"
    description = "Validate PI extraction coverage and source provenance for human review"
    input_model = PiResultValidationInput
    output_model = PiResultValidationOutput
    config_model = PiResultValidationConfig
    production_ready = False
    registration_status = "pending_contract_approval"

    def __init__(self, registry: ToolRegistry) -> None:
        self._registry = registry

    async def run(
        self, config: PiResultValidationConfig, data: PiResultValidationInput, ctx: ToolContext
    ) -> PiResultValidationOutput:
        coverage, provenance = await run_pi_checks(
            self._registry,
            ctx,
            data.source,
            data.extraction,
            data.taxonomy,
            data.required_section_codes,
            data.completeness.total_pages,
            data.completeness.truncated,
            config.coverage,
        )
        source = _source_check(data, ctx)
        issues = list(provenance.issues)
        tables = _check_structure(data, source, issues)
        structural = PiStructuralValidation(
            passed=not any(issue.severity == Severity.ERROR for issue in issues), issues=issues
        )
        warnings = PiExtractionWarnings(
            document=data.source.warnings,
            sections=data.extraction.warnings,
            reader=data.extraction_warnings,
        )
        section_review = [
            PiSectionReview(
                source_index=index, section_id=section.section_id, reasons=section.review_reasons
            )
            for index, section in enumerate(data.extraction.sections)
            if section.review_required or section.review_reasons
        ]
        review_reasons = ["human_review_required"]
        for condition, reason in (
            (source.status != "verified", "source_identity_not_verified"),
            (not structural.passed, "structural_validation_failed"),
            (not coverage.complete, "incomplete_coverage"),
            (coverage.truncated, "truncated_extraction"),
            (warnings.document or warnings.sections or warnings.reader, "extraction_warnings"),
            (data.extraction.unassigned_block_ids, "unassigned_source_blocks"),
            (section_review or coverage.review_sections, "section_review_required"),
        ):
            if condition:
                review_reasons.append(reason)
        return PiResultValidationOutput(
            document_id=data.extraction.document_id,
            taxonomy_id=data.extraction.taxonomy_id,
            taxonomy_version=data.extraction.taxonomy_version,
            completeness=data.completeness,
            source_check=source,
            structural=structural,
            coverage=coverage,
            warnings=warnings,
            section_review=section_review,
            review_reasons=review_reasons,
            unassigned_block_ids=data.extraction.unassigned_block_ids,
            table_block_ids=tables,
            validated=_validated(structural, coverage, source),
        )
