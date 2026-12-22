"""Shared deterministic checks for canonical PI validation and read-only review."""

import asyncio
from dataclasses import replace

from agent_studio.contracts.document import BlockType, NormalizedDocument
from agent_studio.contracts.section import SectionExtractionResult, SectionTaxonomy
from agent_studio.runtime.executor import execute_tool
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.tools.base import ToolContext
from agent_studio.tools.pharma.coverage_validation.canonical_models import (
    CoverageValidatorConfig,
    CoverageValidatorOutput,
)
from agent_studio.tools.pharma.output_validation.schemas import OutputValidateOutput


def readable_pages(document: NormalizedDocument) -> list[int]:
    retained = set(document.reading_order)
    return [
        page.page_number
        for page in document.pages
        if any(
            block.block_id in retained
            and block.type not in {BlockType.HEADER, BlockType.FOOTER, BlockType.IMAGE}
            and (
                block.text.strip()
                or any(cell.strip() for row in block.table_rows or [] for cell in row)
            )
            for block in page.blocks
        )
    ]


def table_block_ids(document: NormalizedDocument) -> set[str]:
    return {
        block.block_id
        for page in document.pages
        for block in page.blocks
        if block.type == BlockType.TABLE or block.table_rows
    }


async def run_pi_checks(
    registry: ToolRegistry,
    context: ToolContext,
    document: NormalizedDocument,
    extraction: SectionExtractionResult,
    taxonomy: SectionTaxonomy,
    required_section_codes: list[str],
    total_pages: int,
    truncated: bool,
    config: CoverageValidatorConfig | None = None,
) -> tuple[CoverageValidatorOutput, OutputValidateOutput]:
    return await asyncio.gather(
        execute_tool(
            registry,
            "coverage_validator",
            "1.0.0",
            {
                "page_count": total_pages,
                "processed_pages": readable_pages(document),
                "truncated": truncated,
                "extraction": extraction.model_dump(mode="json"),
                "taxonomy": taxonomy.model_dump(mode="json"),
                "required_section_codes": required_section_codes,
            },
            replace(
                context, config=config.model_dump() if config else {}, step_id="review_coverage"
            ),
        ),
        execute_tool(
            registry,
            "output.validate",
            "1.0.0",
            {
                "source": document.model_dump(mode="json"),
                "sections": [section.model_dump(mode="json") for section in extraction.sections],
            },
            replace(context, config={}, step_id="review_provenance"),
        ),
    )
