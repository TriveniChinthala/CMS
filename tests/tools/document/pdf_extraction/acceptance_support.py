"""Isolated adapters for invoking published dotted PI tools in a canonical fixture."""

from agent_studio.runtime.registry import ToolRegistry
from agent_studio.tools.base import BaseTool, ToolContext
from agent_studio.tools.document.pdf_extraction.pi_compatible import (
    PiLayoutProjectionTool,
    RichPdfPiCaptureTool,
)
from agent_studio.tools.pharma.coverage_validation.tool import CoverageValidate
from agent_studio.tools.pharma.output_validation.tool import OutputValidate
from agent_studio.tools.pharma.section_extraction.layout_tool import SectionExtractWithLayout
from tests.tools.document.pdf_extraction.compatibility_support import PDF_FIXTURES, _PiLayoutProbe

WORKFLOW = PDF_FIXTURES / "rich_pdf_pi_layout_candidate.yaml"


class _CheckProbe(BaseTool):
    version = "0.1.0"
    production_ready = False
    registration_status = "test_only"

    async def run(self, config, data, ctx: ToolContext):
        return await self.delegate.invoke(config, data, ctx)


class _ValidationProbe(_CheckProbe):
    name = "pi_validation_probe"
    description = "Use the published output validation tool in an isolated canonical fixture"
    delegate = OutputValidate()
    input_model = OutputValidate.input_schema
    output_model = OutputValidate.output_schema


class _CoverageProbe(_CheckProbe):
    name = "pi_coverage_probe"
    description = "Use the published coverage validation tool in an isolated canonical fixture"
    delegate = CoverageValidate()
    input_model = CoverageValidate.input_schema
    output_model = CoverageValidate.output_schema


def acceptance_registry() -> ToolRegistry:
    registry = ToolRegistry()
    for tool in (
        RichPdfPiCaptureTool(),
        PiLayoutProjectionTool(),
        _PiLayoutProbe(SectionExtractWithLayout()),
        _ValidationProbe(),
        _CoverageProbe(),
    ):
        registry.register(tool)
    return registry
