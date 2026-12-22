"""`pi_section_extract` BaseTool implementation."""

from __future__ import annotations

import asyncio

from agent_studio.contracts.section import SectionExtractionResult
from agent_studio.tools.catalog import CatalogTool
from agent_studio.tools.catalog.pi_section_extract.adapter import extract_pi_sections
from agent_studio.tools.catalog.pi_section_extract.models import (
    PiSectionExtractConfig,
    PiSectionExtractInput,
)
from agent_studio.tools.context import ToolContext


class PiSectionExtractTool(CatalogTool):
    """Extract ordered PI sections and provenance from PDF output."""

    name = "pi_section_extract"
    version = "2.0.0"
    description = (
        "Split an extracted PI document and layout into ordered, provenance-linked sections"
    )
    input_model = PiSectionExtractInput
    output_model = SectionExtractionResult
    config_model = PiSectionExtractConfig
    uses_llm = False
    timeout_seconds = 120.0

    async def run(
        self,
        config: PiSectionExtractConfig,
        data: PiSectionExtractInput,
        ctx: ToolContext,
    ) -> SectionExtractionResult:
        return await asyncio.to_thread(extract_pi_sections, config, data)
