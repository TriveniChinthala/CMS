from collections import defaultdict

from agent_studio.contracts.section import Section
from agent_studio.contracts.validation import Severity, ValidationIssue
from agent_studio.tools.base import Tool, ToolContext
from agent_studio.tools.pharma.coverage_validation.schemas import (
    CoverageValidateInput,
    CoverageValidateOutput,
)


class CoverageValidate(Tool):
    name = "coverage.validate"
    version = "1.0.0"
    description = "Check that required PI sections were extracted and are ready for review"
    input_schema = CoverageValidateInput
    output_schema = CoverageValidateOutput

    async def execute(
        self, inputs: CoverageValidateInput, context: ToolContext
    ) -> CoverageValidateOutput:
        result = CoverageValidateOutput()

        def report(code: str, message: str, ref: str | None = None) -> None:
            result.issues.append(
                ValidationIssue(severity=Severity.ERROR, code=code, message=message, ref=ref)
            )

        extraction, taxonomy = inputs.extraction, inputs.taxonomy
        if (extraction.taxonomy_id, extraction.taxonomy_version) != (
            taxonomy.taxonomy_id,
            taxonomy.version,
        ):
            report("coverage_taxonomy_mismatch", "Extraction used a different taxonomy or version")
            return result
        if not inputs.required_codes:
            report("coverage_no_required_codes", "Configure at least one required section code")
            return result

        taxonomy_codes = {entry.code for entry in taxonomy.entries}
        sections_by_code: dict[str, list[Section]] = defaultdict(list)
        for section in extraction.sections:
            if section.taxonomy_code is not None:
                sections_by_code[section.taxonomy_code].append(section)

        for code in dict.fromkeys(inputs.required_codes):
            sections = sections_by_code[code]
            if code not in taxonomy_codes:
                report(
                    "coverage_unknown_code",
                    "Required section code is absent from the taxonomy",
                    code,
                )
            elif not sections:
                result.missing_codes.append(code)
                report("coverage_missing_section", "Required section was not extracted", code)
            elif (
                len(sections) != 1 or sections[0].review_required or not sections[0].content.strip()
            ):
                result.review_codes.append(code)
                report(
                    "coverage_section_needs_review",
                    "Required section is repeated, empty, or flagged for review",
                    code,
                )
            else:
                result.covered_codes.append(code)
        return result
