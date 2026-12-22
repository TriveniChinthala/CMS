"""Isolated PI profile backed by native evidence from the same rich Reader pass."""

from collections import defaultdict
from collections.abc import Sequence
from typing import Literal

import pymupdf
from pydantic import model_validator
from pymupdf.table import Table as NativeTable

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import (
    BlockType,
    DocumentWarning,
    ExtractorInfo,
    NormalizedDocument,
    Page,
)
from agent_studio.core.exceptions import ToolOutputError
from agent_studio.tools.base import BaseTool, ToolContext
from agent_studio.tools.document.normalization.tool import DocumentNormalize
from agent_studio.tools.document.pdf_extraction.reader import _extract_page
from agent_studio.tools.document.pdf_extraction.rich_projection import RichItemLocation
from agent_studio.tools.document.pdf_extraction.rich_schemas import (
    RichPdfExtractInput,
    RichPdfExtractOutput,
    Sha256,
)
from agent_studio.tools.document.pdf_extraction.rich_tool import _extract_rich_pdf
from agent_studio.tools.document.pdf_extraction.schemas import (
    PdfExtractLayoutOutput,
    PdfExtractOutput,
    PdfLayout,
    PdfLayoutLine,
)
from agent_studio.tools.document.pdf_extraction.standalone.document import BBox, Table


class RichPdfWithPiEvidence(ContractModel):
    rich: RichPdfExtractOutput
    pi_evidence: PdfExtractLayoutOutput

    @model_validator(mode="after")
    def _matching_documents(self) -> "RichPdfWithPiEvidence":
        document, layout = self.pi_evidence.document, self.pi_evidence.layout
        if (
            document.document_id != self.rich.document_id
            or layout.document_id != document.document_id
        ):
            raise ValueError("PI layout evidence belongs to a different document")
        captured_pages = [(page.page_number, page.width, page.height) for page in document.pages]
        rich_pages = [
            (page.page_number, page.visible_box.width, page.visible_box.height)
            for page in self.rich.pages
        ]
        if captured_pages != rich_pages:
            raise ValueError("PI layout evidence does not match the rich page geometry")
        for item in self.rich.extraction.items:
            table = item.content
            if not isinstance(table, Table):
                continue
            origins = set()
            for cell in table.cells:
                origin = cell.row, cell.column
                if (
                    cell.row < 0
                    or cell.column < 0
                    or cell.rowspan < 1
                    or cell.colspan < 1
                    or cell.row + cell.rowspan > table.row_count
                    or cell.column + cell.colspan > table.column_count
                    or origin in origins
                ):
                    raise ValueError("Rich table cell does not match its grid")
                origins.add(origin)
        return self


class RichPdfPiCaptureTool(BaseTool):
    name = "pdf_extract"
    version = "3.1.0"
    description = "Capture rich PDF extraction and PI layout evidence in one Reader pass"
    input_model = RichPdfExtractInput
    output_model = RichPdfWithPiEvidence
    production_ready = False
    registration_status = "pending_contract_approval"

    @classmethod
    def output_schema(cls) -> dict:
        # The wire output includes derived text on each rich text block.
        return cls.output_model.model_json_schema(mode="serialization")

    async def run(
        self, config: None, data: RichPdfExtractInput, ctx: ToolContext
    ) -> RichPdfWithPiEvidence:
        pages: list[Page] = []
        lines: dict[str, list[PdfLayoutLine]] = {}
        columns: dict[str, int] = {}
        warnings: list[DocumentWarning] = []

        def capture(page: pymupdf.Page, native_tables: Sequence[NativeTable] | None) -> None:
            if native_tables is None:
                raise ToolOutputError(
                    "PI layout evidence requires successful native table detection"
                )
            projected, page_lines, page_columns, warning = _extract_page(
                page, include_layout=True, native_tables=native_tables
            )
            pages.append(projected)
            lines.update(page_lines)
            columns.update(page_columns)
            if warning is not None:
                warnings.append(warning)

        rich = await _extract_rich_pdf(data, ctx, on_layout_page=capture)
        return RichPdfWithPiEvidence(
            rich=rich,
            pi_evidence=PdfExtractLayoutOutput(
                document=PdfExtractOutput(
                    document_id=rich.document_id,
                    page_count=len(pages),
                    pages=pages,
                    extractor=ExtractorInfo(name="pymupdf", version=pymupdf.VersionBind),
                    warnings=warnings,
                ),
                layout=PdfLayout(
                    document_id=rich.document_id, lines_by_block=lines, columns_by_block=columns
                ),
            ),
        )


class PiBlockSource(ContractModel):
    """Native page evidence plus geometric links to overlapping rich items."""

    page_number: int
    source_box: tuple[float, float, float, float]
    overlapping_rich_items: list[RichItemLocation]


class PiLayoutProjection(ContractModel):
    profile: Literal["pi_native_layout_v1"] = "pi_native_layout_v1"
    source_sha256: Sha256
    document: NormalizedDocument
    layout: PdfLayout
    source_items: dict[str, PiBlockSource]

    @model_validator(mode="after")
    def _validate_layout_and_sources(self) -> "PiLayoutProjection":
        blocks = {block.block_id: block for page in self.document.pages for block in page.blocks}
        if (
            self.layout.document_id != self.document.document_id
            or self.source_items.keys() != blocks.keys()
        ):
            raise ValueError("PI layout and provenance must match the projected document")
        if list(blocks) != self.document.reading_order:
            raise ValueError("PI reading order differs from the native block order")
        if (
            not (self.layout.lines_by_block.keys() | self.layout.columns_by_block.keys())
            <= blocks.keys()
        ):
            raise ValueError("PI layout contains an unknown native block")
        for block_id, block in blocks.items():
            source = self.source_items[block_id]
            if (
                block.page_number != source.page_number
                or block.bbox != source.source_box
                or any(
                    item.page_number != source.page_number for item in source.overlapping_rich_items
                )
            ):
                raise ValueError("PI provenance differs from the native source geometry")
            if block.type != BlockType.TABLE:
                lines = self.layout.lines_by_block.get(block_id, [])
                if "\n".join(line.text for line in lines) != block.text:
                    raise ValueError("PI layout text differs from its native source block")
        return self


def _link_sources(
    document: NormalizedDocument, rich: RichPdfExtractOutput
) -> dict[str, PiBlockSource]:
    by_page: dict[int, list[tuple[BBox, RichItemLocation]]] = defaultdict(list)
    for item in rich.extraction.items:
        if item.bbox is not None:
            by_page[item.page].append(
                (
                    item.bbox,
                    RichItemLocation(
                        page_number=item.page, item_number=item.line_number, kind=item.kind
                    ),
                )
            )
    sources = {}
    for page in document.pages:
        for block in page.blocks:
            if block.bbox is None:
                raise ToolOutputError("PI native block lacks source geometry")
            source_box = BBox(*block.bbox)
            matches = [
                location
                for box, location in by_page[page.page_number]
                if max(box.overlap_ratio(source_box), source_box.overlap_ratio(box)) >= 0.5
            ]
            sources[block.block_id] = PiBlockSource(
                page_number=page.page_number,
                source_box=block.bbox,
                overlapping_rich_items=matches,
            )
    return sources


class PiLayoutProjectionTool(BaseTool):
    name = "rich_pdf_project_pi"
    version = "0.1.0"
    description = "Normalize captured native PI layout and link it to the rich PDF result"
    input_model = RichPdfWithPiEvidence
    output_model = PiLayoutProjection
    production_ready = False
    registration_status = "pending_contract_approval"

    @classmethod
    def input_schema(cls) -> dict:
        schema = super().input_schema()
        # Standalone callers may leave derived text out. The Reader includes it, and the
        # rich input model checks it against the lines before parsing.
        serialized = RichPdfWithPiEvidence.model_json_schema(mode="serialization")
        schema["$defs"]["TextBlock"]["properties"]["text"] = serialized["$defs"]["TextBlock"][
            "properties"
        ]["text"]
        return schema

    async def run(
        self, config: None, data: RichPdfWithPiEvidence, ctx: ToolContext
    ) -> PiLayoutProjection:
        captured = data.pi_evidence
        normalizer = DocumentNormalize()
        document = await normalizer.invoke({}, {"document": captured.document.model_dump()}, ctx)
        return PiLayoutProjection(
            source_sha256=data.rich.source_sha256,
            document=document,
            layout=captured.layout,
            source_items=_link_sources(document, data.rich),
        )
