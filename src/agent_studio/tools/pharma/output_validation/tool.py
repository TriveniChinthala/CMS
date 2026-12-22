from operator import itemgetter

from agent_studio.contracts.document import BlockType
from agent_studio.contracts.validation import Severity, ValidationIssue
from agent_studio.tools.base import Tool, ToolContext
from agent_studio.tools.pharma.output_validation.harvest import validate_harvest
from agent_studio.tools.pharma.output_validation.schemas import (
    OutputValidateInput,
    OutputValidateOutput,
)

_EXCLUDED_TYPES = {BlockType.HEADER, BlockType.FOOTER}


class OutputValidate(Tool):
    name = "output.validate"
    version = "1.0.0"
    description = "Validate PI section boundaries or Harvest claim and evidence sources"
    input_schema = OutputValidateInput
    output_schema = OutputValidateOutput

    async def execute(
        self, inputs: OutputValidateInput, context: ToolContext
    ) -> OutputValidateOutput:
        issues: list[ValidationIssue] = []

        def report(code: str, message: str, ref: str | None = None) -> None:
            issues.append(
                ValidationIssue(severity=Severity.ERROR, code=code, message=message, ref=ref)
            )

        if inputs.claims is not None or inputs.evidence is not None:
            validate_harvest(inputs, report)
            return OutputValidateOutput(issues=issues)

        if not inputs.sections:
            report("missing_sections", "No PI sections were supplied for validation")
            return OutputValidateOutput(issues=issues)

        pages = {page.page_number for page in inputs.source.pages}
        blocks = {block.block_id: block for page in inputs.source.pages for block in page.blocks}
        reading_order = [
            block_id
            for block_id in inputs.source.reading_order
            if blocks[block_id].type not in _EXCLUDED_TYPES
        ]
        positions = {block_id: index for index, block_id in enumerate(reading_order)}
        spans: list[tuple[int, int, str]] = []
        section_ids: set[str] = set()
        last_section_start = -1

        for section in inputs.sections:
            section_id = section.section_id
            if section_id in section_ids:
                report("duplicate_section_id", "Section ID occurs more than once", section_id)
            section_ids.add(section_id)

            if section.page_start not in pages or section.page_end not in pages:
                report(
                    "invalid_section_page", "Section range references an absent page", section_id
                )
            if not section.source_block_ids:
                report("missing_source_blocks", "Section has no source block IDs", section_id)
                continue

            seen: set[str] = set()
            valid_ids: list[str] = []
            for block_id in section.source_block_ids:
                if block_id in seen:
                    report(
                        "duplicate_source_block",
                        f"Source block {block_id!r} is repeated",
                        section_id,
                    )
                    continue
                seen.add(block_id)
                if block_id not in blocks:
                    report(
                        "unknown_source_block",
                        f"Source block {block_id!r} does not exist",
                        section_id,
                    )
                elif block_id not in positions:
                    report(
                        "excluded_source_block",
                        f"Source block {block_id!r} is outside the retained reading order",
                        section_id,
                    )
                else:
                    valid_ids.append(block_id)
            if not valid_ids:
                continue

            section_positions = [positions[block_id] for block_id in valid_ids]
            start, end = min(section_positions), max(section_positions)
            if section_positions != sorted(section_positions):
                report("source_block_order", "Source blocks are out of reading order", section_id)
            if start < last_section_start:
                report("section_order", "Section starts before the previous section", section_id)
            last_section_start = start
            spans.append((start, end, section_id))

            source_pages = [blocks[block_id].page_number for block_id in valid_ids]
            expected_range = (min(source_pages), max(source_pages))
            if len(valid_ids) == len(seen):
                range_matches = (section.page_start, section.page_end) == expected_range
                if end - start + 1 != len(valid_ids):
                    report("section_source_gap", "Section skips retained source blocks", section_id)
            else:
                range_matches = (
                    section.page_start <= expected_range[0] <= expected_range[1] <= section.page_end
                )
            if not range_matches:
                report(
                    "section_page_range_mismatch",
                    f"Resolved source blocks span pages {expected_range[0]} to {expected_range[1]}",
                    section_id,
                )

        furthest_end, previous_id = -1, ""
        for start, end, section_id in sorted(spans, key=itemgetter(0)):
            if start <= furthest_end:
                report(
                    "overlapping_sections",
                    f"Section overlaps the source range of section {previous_id!r}",
                    section_id,
                )
            if end > furthest_end:
                furthest_end, previous_id = end, section_id

        return OutputValidateOutput(issues=issues)
