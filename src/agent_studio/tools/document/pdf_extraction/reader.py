"""Native PDF extraction adapted from pdf-reader-agent at f35713d.

The branch's raw span reconstruction, table-region exclusion, and y-band reading
order are used here with Agent Studio's page and block contracts.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from threading import Lock

import pymupdf
from pymupdf.table import Table as NativeTable

from agent_studio.contracts.document import Block, BlockType, DocumentWarning, ExtractorInfo, Page
from agent_studio.core.exceptions import ToolInputError
from agent_studio.tools.document.pdf_extraction.schemas import (
    PdfExtractLayoutOutput,
    PdfExtractOutput,
    PdfLayout,
    PdfLayoutLine,
)

_Y_BAND = 6.0
_SAME_ROW_TOLERANCE = 1.0 / 0.3528  # One millimeter in PDF points.
_SAME_ROW_GAP = 40.0
_TABLE_OVERLAP = 0.55
_PAGE_OVERLAP = 0.80
_GUTTER_HALF_WIDTH = 0.015
_MIN_COLUMN_VERTICAL_OVERLAP = 24.0
_TEXT_FLAGS = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
_PDF_LOCK = Lock()


@dataclass(frozen=True)
class _TextLine:
    bbox: pymupdf.Rect
    text: str
    bold: bool


@dataclass(frozen=True)
class _PageItem:
    bbox: pymupdf.Rect
    type: BlockType
    text: str = ""
    table_rows: list[list[str]] | None = None
    lines: tuple[_TextLine, ...] = ()


def _reading_key(bbox: pymupdf.Rect) -> tuple[float, float]:
    """Order top-to-bottom in rows, then left-to-right within each row."""
    return (round(bbox.y0 / _Y_BAND) * _Y_BAND, bbox.x0)


def _order_column_region(
    region: list[tuple[int, _PageItem, int]],
) -> list[tuple[int, _PageItem, int]]:
    left = [entry[1].bbox for entry in region if entry[2] == 1 and entry[1].lines]
    right = [entry[1].bbox for entry in region if entry[2] == 2 and entry[1].lines]
    if len(left) >= 2 and len(right) >= 2:
        start = max(min(box.y0 for box in left), min(box.y0 for box in right))
        end = min(max(box.y1 for box in left), max(box.y1 for box in right))
        if end - start >= _MIN_COLUMN_VERTICAL_OVERLAP:
            return sorted(region, key=lambda entry: entry[2])
    return [(number, item, 0) for number, item, _ in region]


def _column_reading_order(
    items: list[_PageItem], page_box: pymupdf.Rect
) -> list[tuple[int, _PageItem, int]]:
    # Keep the original row-order ordinal as the source ID, even when reading order changes.
    middle = (page_box.x0 + page_box.x1) / 2
    half_gutter = page_box.width * _GUTTER_HALF_WIDTH
    ordered: list[tuple[int, _PageItem, int]] = []
    region: list[tuple[int, _PageItem, int]] = []
    for number, item in enumerate(items, start=1):
        if item.bbox.x1 <= middle - half_gutter:
            region.append((number, item, 1))
        elif item.bbox.x0 >= middle + half_gutter:
            region.append((number, item, 2))
        else:
            # A block crossing the gutter separates the regions above and below it.
            ordered.extend(_order_column_region(region))
            region.clear()
            ordered.append((number, item, 0))
    ordered.extend(_order_column_region(region))
    return ordered


def _overlap_ratio(box: pymupdf.Rect, region: pymupdf.Rect) -> float:
    return (box & region).get_area() / box.get_area() if not box.is_empty else 0.0


def _raw_line_text(line: dict) -> str:
    return "".join(span.get("text") or "" for span in (line.get("spans") or []))


def _separated_on_same_row(before: pymupdf.Rect, after: pymupdf.Rect) -> bool:
    return (
        abs(before.y0 - after.y0) < _SAME_ROW_TOLERANCE
        and max(after.x0 - before.x1, before.x0 - after.x1) >= _SAME_ROW_GAP
    )


def _text_items(
    page: pymupdf.Page, page_box: pymupdf.Rect, table_regions: list[pymupdf.Rect]
) -> list[_PageItem]:
    items = []
    for block in page.get_text("dict", flags=_TEXT_FLAGS, sort=True)["blocks"]:
        if (
            block["type"] != 0
            or _overlap_ratio(pymupdf.Rect(block["bbox"]), page_box) < _PAGE_OVERLAP
        ):
            continue
        groups: list[list[_TextLine]] = []
        for line in block["lines"]:
            line_box = pymupdf.Rect(line["bbox"])
            # Exclude table content line by line so adjacent text in the same block survives.
            if any(_overlap_ratio(line_box, region) >= _TABLE_OVERLAP for region in table_regions):
                continue
            text = _raw_line_text(line).strip()
            if not text:
                continue
            # The source extractor splits distant items even if PyMuPDF groups them in one block.
            if not groups or _separated_on_same_row(groups[-1][-1].bbox, line_box):
                groups.append([])
            bold = any(
                (span.get("flags", 0) & pymupdf.TEXT_FONT_BOLD) and (span.get("text") or "").strip()
                for span in line.get("spans", [])
            )
            groups[-1].append(_TextLine(line_box, text, bold))
        for group in groups:
            bbox = pymupdf.Rect()
            for line in group:
                bbox |= line.bbox
            items.append(
                _PageItem(
                    bbox,
                    BlockType.PARAGRAPH,
                    text="\n".join(line.text for line in group),
                    lines=tuple(group),
                )
            )
    return items


def _table_items(
    page: pymupdf.Page, native_tables: Sequence[NativeTable] | None = None
) -> list[_PageItem]:
    items = []
    for table in page.find_tables().tables if native_tables is None else native_tables:
        rows = [[cell or "" for cell in row] for row in table.extract()]
        if any(cell.strip() for row in rows for cell in row):
            items.append(_PageItem(pymupdf.Rect(table.bbox), BlockType.TABLE, table_rows=rows))
    return items


def extract_pdf(data: bytes, document_id: str) -> PdfExtractOutput:
    document, _ = _extract_pdf(data, document_id, include_layout=False)
    return document


def extract_pdf_with_layout(data: bytes, document_id: str) -> PdfExtractLayoutOutput:
    document, layout = _extract_pdf(data, document_id, include_layout=True)
    return PdfExtractLayoutOutput(document=document, layout=layout)


def _extract_page(
    page: pymupdf.Page,
    *,
    include_layout: bool,
    native_tables: Sequence[NativeTable] | None = None,
) -> tuple[Page, dict[str, list[PdfLayoutLine]], dict[str, int], DocumentWarning | None]:
    """Build the legacy page view, optionally using the Reader's existing table detection."""
    lines_by_block: dict[str, list[PdfLayoutLine]] = {}
    columns_by_block: dict[str, int] = {}
    number = page.number + 1
    page_box = page.rect * page.derotation_matrix
    tables = _table_items(page, native_tables)
    items = _text_items(page, page_box, [table.bbox for table in tables]) + tables
    items.sort(key=lambda item: _reading_key(item.bbox))
    warning = (
        None
        if items
        else DocumentWarning(
            code="pdf_no_text_layer",
            message="No native text or table content was extracted from this page",
            page_number=number,
        )
    )
    blocks = []
    ordered = (
        _column_reading_order(items, page_box)
        if include_layout
        else [(index, item, 0) for index, item in enumerate(items, start=1)]
    )
    for index, item, column in ordered:
        block_id = f"p{number}_b{index}"
        blocks.append(
            Block(
                block_id=block_id,
                type=item.type,
                text=item.text,
                page_number=number,
                bbox=tuple(item.bbox),
                table_rows=item.table_rows,
            )
        )
        if column in (1, 2):
            columns_by_block[block_id] = column
        if include_layout and item.lines:
            lines_by_block[block_id] = [
                PdfLayoutLine(
                    text=line.text,
                    bold=line.bold,
                    x=(line.bbox.x0 - page_box.x0) / page_box.width,
                    y=(line.bbox.y0 - page_box.y0) / page_box.height,
                    height=max(line.bbox.height / page_box.height, 0.000001),
                )
                for line in item.lines
            ]
    return (
        Page(page_number=number, width=page_box.width, height=page_box.height, blocks=blocks),
        lines_by_block,
        columns_by_block,
        warning,
    )


def _extract_pdf(
    data: bytes, document_id: str, *, include_layout: bool
) -> tuple[PdfExtractOutput, PdfLayout]:
    pages = []
    warnings = []
    lines_by_block = {}
    columns_by_block = {}
    try:
        # PyMuPDF page and table operations share native state within a process.
        with _PDF_LOCK, pymupdf.open(stream=data, filetype="pdf") as document:
            if not document.is_pdf or document.needs_pass:
                raise ToolInputError("Expected a readable PDF without password protection")
            # Keep stdout usable as JSON when pdf.extract is invoked from the Studio CLI.
            if hasattr(pymupdf, "no_recommend_layout"):
                pymupdf.no_recommend_layout()
            for page in document:
                captured, lines, columns, warning = _extract_page(
                    page, include_layout=include_layout
                )
                pages.append(captured)
                lines_by_block.update(lines)
                columns_by_block.update(columns)
                if warning is not None:
                    warnings.append(warning)
    except (pymupdf.FileDataError, pymupdf.EmptyFileError) as exc:
        raise ToolInputError("PDF is empty or unreadable") from exc

    result = PdfExtractOutput(
        document_id=document_id,
        page_count=len(pages),
        pages=pages,
        extractor=ExtractorInfo(name="pymupdf", version=pymupdf.VersionBind),
        warnings=warnings,
    )
    return result, PdfLayout(
        document_id=document_id, lines_by_block=lines_by_block, columns_by_block=columns_by_block
    )
