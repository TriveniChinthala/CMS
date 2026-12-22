"""Shared fixtures and isolated registry wiring for the rich PDF candidate."""

from pathlib import Path
from tempfile import TemporaryDirectory

import pymupdf

from agent_studio.runtime.registry import ToolRegistry
from agent_studio.tools.base import BaseTool, ToolContext
from agent_studio.tools.document.pdf_extraction.rich_projection import RichPdfProjectionTool
from agent_studio.tools.document.pdf_extraction.rich_tool import RichPdfExtractTool
from agent_studio.tools.pharma.section_extraction.layout_tool import SectionExtractWithLayout
from agent_studio.tools.pharma.section_extraction.schemas import (
    SectionExtractLayoutConfig,
    SectionExtractLayoutInput,
    SectionExtractOutput,
)
from tests.tools.document.pdf_extraction.rich_pdf_fixture import write_rich_pdf_fixture

REPO = Path(__file__).resolve().parents[4]
PDF_FIXTURES = REPO / "tests/fixtures"
PROJECTION_WORKFLOW = REPO / "workflows/examples/rich_pdf_projection_candidate.yaml"
PI_WORKFLOW = PDF_FIXTURES / "rich_pdf_pi_candidate.yaml"


class _PiLayoutProbe(BaseTool):
    """Test-only canonical name for invoking the published dotted PI tool unchanged."""

    name = "pi_layout_probe"
    version = "0.1.0"
    description = "Invoke the existing PI layout tool for the isolated compatibility test"
    input_model = SectionExtractLayoutInput
    output_model = SectionExtractOutput
    config_model = SectionExtractLayoutConfig
    production_ready = False
    registration_status = "test_only"

    def __init__(self, delegate: SectionExtractWithLayout):
        self.delegate = delegate

    async def run(
        self, config: SectionExtractLayoutConfig, data: SectionExtractLayoutInput, ctx: ToolContext
    ) -> SectionExtractOutput:
        return await self.delegate.invoke(config, data, ctx)


def candidate_registry(*, include_pi: bool = False) -> ToolRegistry:
    registry = ToolRegistry()
    registry.register(RichPdfExtractTool())
    registry.register(RichPdfProjectionTool())
    if include_pi:
        delegate = SectionExtractWithLayout()
        registry.register(delegate)
        registry.register(_PiLayoutProbe(delegate))
    return registry


def write_compatibility_pdf(path: Path) -> None:
    with TemporaryDirectory(prefix="pdf-compat-fixture-") as folder:
        base = Path(folder) / "base.pdf"
        write_rich_pdf_fixture(base)
        with pymupdf.open(base) as source, pymupdf.open() as pdf:
            pdf.insert_pdf(source)
            page = pdf.new_page(width=540, height=440)
            for y in (100, 128, 188, 218):
                page.draw_line((80, y), (460, y))
            page.draw_line((240, 158), (460, 158))
            for x in (80, 240, 460):
                page.draw_line((x, 100), (x, 218))
            for x, y, text in (
                (90, 120, "Group"),
                (250, 120, "Condition"),
                (90, 165, "Shared vertical"),
                (250, 149, "First condition"),
                (250, 179, "Second condition"),
                (90, 209, "Separate row"),
                (250, 209, "Last condition"),
            ):
                page.insert_text((x, y), text)

            page = pdf.new_page(width=500, height=320)
            pixmap = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 80, 60), False)
            pixmap.clear_with(220)
            pixmap.set_rect(pymupdf.IRect(6, 6, 61, 42), (225, 27, 53))
            # Unrotated and rotated placement rectangles deliberately do not overlap.
            page.insert_image((45, 205, 145, 265), stream=pixmap.tobytes("png"))
            page.insert_text((70, 125), "Rotated graphic test")
            page.set_rotation(90)
            pdf.save(path)
