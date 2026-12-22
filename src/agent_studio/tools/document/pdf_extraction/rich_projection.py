"""Proposed projection of rich PDF results into the existing Studio document contracts."""

import asyncio
from collections import defaultdict
from math import isfinite
from typing import Literal

from pydantic import Field, model_validator

from agent_studio.contracts.base import ContractModel
from agent_studio.contracts.document import Block, BlockType, NormalizedDocument, Page
from agent_studio.core.exceptions import ToolInputError
from agent_studio.tools.base import BaseTool, ToolContext
from agent_studio.tools.document.pdf_extraction.rich_schemas import RichPdfExtractOutput, Sha256
from agent_studio.tools.document.pdf_extraction.schemas import PdfLayout, PdfLayoutLine
from agent_studio.tools.document.pdf_extraction.standalone.document import (
    BBox,
    ContentKind,
    ImageRef,
    Table,
    TextBlock,
)

type LimitationCode = Literal[
    "standalone_order_no_column_membership",
    "rotation_and_page_boxes_rich_only",
    "text_formatting_and_line_boxes_rich_only",
    "merged_cell_structure_and_styles_rich_only",
    "image_assets_and_labels_rich_only",
    "text_layout_missing",
]


class RichItemLocation(ContractModel):
    page_number: int = Field(ge=1)
    item_number: int = Field(ge=1)
    kind: ContentKind

    @property
    def block_id(self) -> str:
        # A distinct ID namespace preserves the published pN_bN contract.
        return f"p{self.page_number}_r{self.item_number}"


class ProjectionLimitation(ContractModel):
    code: LimitationCode
    block_ids: list[str] = Field(default_factory=list)


_BLOCK_TYPES = {
    ContentKind.TEXT: BlockType.PARAGRAPH,
    ContentKind.TABLE: BlockType.TABLE,
    ContentKind.IMAGE: BlockType.IMAGE,
}


class RichPdfProjection(ContractModel):
    profile: Literal["rich_source_order_v1"] = "rich_source_order_v1"
    source_sha256: Sha256
    document: NormalizedDocument
    layout: PdfLayout
    source_items: dict[str, RichItemLocation]
    limitations: list[ProjectionLimitation]

    @model_validator(mode="after")
    def _validate_mapping(self) -> "RichPdfProjection":
        blocks = {block.block_id: block for page in self.document.pages for block in page.blocks}
        if self.layout.document_id != self.document.document_id:
            raise ValueError("Projection layout belongs to a different document")
        if list(blocks) != self.document.reading_order or self.source_items.keys() != blocks.keys():
            raise ValueError("Projection provenance must match the ordered document blocks")
        for block_id, location in self.source_items.items():
            block = blocks[block_id]
            if (
                location.block_id != block_id
                or location.page_number != block.page_number
                or _BLOCK_TYPES[location.kind] != block.type
            ):
                raise ValueError("Projection provenance has an invalid source item")
        if self.layout.columns_by_block:
            raise ValueError("Rich source order has no column assignments")

        missing = set()
        seen = set()
        for limitation in self.limitations:
            ids = set(limitation.block_ids)
            if (
                limitation.code in seen
                or not ids <= blocks.keys()
                or len(ids) != len(limitation.block_ids)
            ):
                raise ValueError("Projection limitations have invalid block identifiers")
            seen.add(limitation.code)
            if limitation.code == "text_layout_missing":
                missing = ids
        text_blocks = {key for key, block in blocks.items() if block.type == BlockType.PARAGRAPH}
        lines = self.layout.lines_by_block
        if missing & lines.keys() or text_blocks != lines.keys() | missing:
            raise ValueError("Text blocks must have corresponding layout or a reported limitation")
        for key, values in lines.items():
            if "\n".join(line.text for line in values) != blocks[key].text:
                raise ValueError("Projection layout text differs from its document block")
        return self


def _usable_box(box: BBox) -> bool:
    return (
        all(isfinite(value) for value in box.to_tuple())
        and isfinite(box.width)
        and isfinite(box.height)
        and box.width > 0
        and box.height > 0
    )


def _layout_lines(block: TextBlock, visible: BBox) -> list[PdfLayoutLine] | None:
    if not _usable_box(visible):
        return None
    lines = []
    for line in block.lines:
        if not _usable_box(line.bbox) or (line.text.strip() and not line.spans):
            return None
        x = (line.bbox.x0 - visible.x0) / visible.width
        y = (line.bbox.y0 - visible.y0) / visible.height
        height = line.bbox.height / visible.height
        if not all(isfinite(value) for value in (x, y, height)) or height <= 0:
            return None
        lines.append(
            PdfLayoutLine(
                text=line.text,
                x=x,
                y=y,
                height=height,
                bold=any(span.bold and span.text.strip() for span in line.spans),
            )
        )
    return lines


def _table_rows(table: Table) -> list[list[str]]:
    if table.row_count < 1 or table.column_count < 1:
        raise ToolInputError("Rich table dimensions must be positive")
    rows = [[""] * table.column_count for _ in range(table.row_count)]
    covered: set[tuple[int, int]] = set()
    for cell in table.cells:
        if (
            cell.row < 0
            or cell.column < 0
            or cell.rowspan < 1
            or cell.colspan < 1
            or cell.row + cell.rowspan > table.row_count
            or cell.column + cell.colspan > table.column_count
        ):
            raise ToolInputError("Rich table cell falls outside its declared grid")
        for row in range(cell.row, cell.row + cell.rowspan):
            for column in range(cell.column, cell.column + cell.colspan):
                if (row, column) in covered:
                    raise ToolInputError("Rich table has overlapping cell spans")
                covered.add((row, column))
        # A merge contributes its value once, at the top-left anchor.
        rows[cell.row][cell.column] = cell.text
    return rows


def project_rich_pdf(rich: RichPdfExtractOutput) -> RichPdfProjection:
    """Project a validated rich result without reopening the PDF or modifying the source."""
    source_items: dict[str, RichItemLocation] = {}
    blocks_by_page: dict[int, list[Block]] = defaultdict(list)
    lines_by_block: dict[str, list[PdfLayoutLine]] = {}
    losses: dict[LimitationCode, list[str]] = {
        "standalone_order_no_column_membership": [],
        "rotation_and_page_boxes_rich_only": [],
    }
    for item in rich.extraction.items:
        location = RichItemLocation(
            page_number=item.page, item_number=item.line_number, kind=item.kind
        )
        key = location.block_id
        source_items[key] = location
        content = item.content
        text = ""
        rows = None
        if isinstance(content, TextBlock):
            text = content.text
            lines = _layout_lines(content, rich.pages[item.page - 1].visible_box)
            if lines is None:
                losses.setdefault("text_layout_missing", []).append(key)
            else:
                lines_by_block[key] = lines
            losses.setdefault("text_formatting_and_line_boxes_rich_only", []).append(key)
        elif isinstance(content, Table):
            rows = _table_rows(content)
            losses.setdefault("merged_cell_structure_and_styles_rich_only", []).append(key)
        elif isinstance(content, ImageRef):
            losses.setdefault("image_assets_and_labels_rich_only", []).append(key)
        blocks_by_page[item.page].append(
            Block(
                block_id=key,
                type=_BLOCK_TYPES[item.kind],
                text=text,
                page_number=item.page,
                bbox=item.bbox.to_tuple() if item.bbox is not None else None,
                table_rows=rows,
            )
        )

    pages = [
        Page(
            page_number=page.page_number,
            width=page.visible_box.width if _usable_box(page.visible_box) else None,
            height=page.visible_box.height if _usable_box(page.visible_box) else None,
            blocks=blocks_by_page[page.page_number],
        )
        for page in rich.pages
    ]
    return RichPdfProjection(
        source_sha256=rich.source_sha256,
        document=NormalizedDocument(
            document_id=rich.document_id,
            page_count=rich.extraction.page_count,
            pages=pages,
            warnings=[warning.model_copy() for warning in rich.warnings],
            reading_order=list(source_items),
        ),
        layout=PdfLayout(document_id=rich.document_id, lines_by_block=lines_by_block),
        source_items=source_items,
        limitations=[
            ProjectionLimitation(code=code, block_ids=ids) for code, ids in losses.items()
        ],
    )


class RichPdfProjectionTool(BaseTool):
    name = "rich_pdf_project"
    version = "0.1.0"
    description = "Project a rich PDF result without re-extraction"
    input_model = RichPdfExtractOutput
    output_model = RichPdfProjection
    production_ready = False
    registration_status = "pending_contract_approval"

    async def run(
        self, config: None, data: RichPdfExtractOutput, ctx: ToolContext
    ) -> RichPdfProjection:
        return await asyncio.to_thread(project_rich_pdf, data)
