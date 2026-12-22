"""PyMuPDF extraction engine reusing CMS column_regions, hidden_white_text, and table extraction."""

from __future__ import annotations

import re
from typing import Literal

import pymupdf

from agent_studio.contracts.document import (
    Block,
    BlockType,
    DocumentWarning,
    ExtractorInfo,
    NormalizedDocument,
    Page,
)
from agent_studio.core.exceptions import ToolInputError
from agent_studio.tools.document.pdf_extraction.canonical_v2_models import (
    PdfExtractConfig,
    PdfExtractOutput,
)
from agent_studio.tools.document.pdf_extraction.schemas import PdfLayout, PdfLayoutLine

_RATIO_RE = re.compile(r"^\d+\s*/\s*\d+$")
_NUMERIC_CHART_RE = re.compile(r"^[−+-]?\d+(?:[.,]\d+)?(?:\s*%|\s*/\s*\d+)?$")


def _clean_text(text: str) -> str:
    return " ".join((text or "").replace("\x00", " ").split())


def _overlap_ratio(
    a: tuple[float, float, float, float], b: tuple[float, float, float, float]
) -> float:
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    area = max(0.0, ax1 - ax0) * max(0.0, ay1 - ay0)
    if area <= 0:
        return 0.0
    ix0, iy0, ix1, iy1 = max(ax0, bx0), max(ay0, by0), min(ax1, bx1), min(ay1, by1)
    if ix1 <= ix0 or iy1 <= iy0:
        return 0.0
    return ((ix1 - ix0) * (iy1 - iy0)) / area


def _overlaps_any(
    box: tuple[float, float, float, float],
    rects: list[tuple[float, float, float, float]],
    threshold: float = 0.4,
) -> bool:
    return any(
        _overlap_ratio(box, r) >= threshold or _overlap_ratio(r, box) >= threshold for r in rects
    )


def column_regions(page: pymupdf.Page) -> list[pymupdf.Rect]:
    """Split at gutters separating substantial text runs, as in CMS `read_pi_pdf.py`."""
    boxes = sorted(
        line["bbox"]
        for block in page.get_text("dict", flags=pymupdf.TEXTFLAGS_TEXT).get("blocks", [])
        for line in block.get("lines", [])
        if any(span.get("text", "").strip() for span in line.get("spans", []))
    )
    bands: list[tuple[float, float, set[int]]] = []
    for x0, y0, x1, _ in boxes:
        if bands and x0 < bands[-1][1] + 6:
            left, right, rows = bands[-1]
            bands[-1] = (left, max(right, x1), rows | {round(y0 / 4)})
        else:
            bands.append((x0, x1, {round(y0 / 4)}))

    boundaries = [page.rect.x0]
    for left, right in zip(bands, bands[1:], strict=False):
        if all(end - start >= 55 and len(rows) >= 3 for start, end, rows in (left, right)):
            boundaries.append((left[1] + right[0]) / 2)
    boundaries.append(page.rect.x1)
    return [
        pymupdf.Rect(x0, page.rect.y0, x1, page.rect.y1)
        for x0, x1 in zip(boundaries, boundaries[1:], strict=False)
    ]


def hidden_white_text(
    page: pymupdf.Page, data: dict
) -> list[tuple[tuple[float, float, float, float], str]]:
    """Detect invisible white-on-white glyphs, as in CMS `harvest_pdf/visibility.py`."""
    has_white = any(
        span.get("color") == 0xFFFFFF
        for block in data.get("blocks", [])
        for line in block.get("lines", [])
        for span in line.get("spans", [])
    )
    if not has_white:
        return []

    hidden: list[tuple[tuple[float, float, float, float], str]] = []
    for span in page.get_texttrace():
        color = span.get("color", ())
        if span.get("type") != 0 or not color or min(color) < 0.999:
            continue
        text = "".join(chr(char[0]) for char in span.get("chars", [])).strip()
        rect = pymupdf.Rect(span["bbox"]) & page.rect
        if len(text) < 3 or rect.is_empty or rect.width < 10 or rect.height < 5:
            continue
        scale = min(0.6, 400 / max(rect.width, rect.height))
        pixmap = page.get_pixmap(
            matrix=pymupdf.Matrix(scale, scale), clip=rect, colorspace=pymupdf.csGRAY
        )
        samples = pixmap.samples
        if len(samples) >= 24 and sum(pixel < 250 for pixel in samples) <= len(samples) * 0.015:
            hidden.append(((float(rect.x0), float(rect.y0), float(rect.x1), float(rect.y1)), text))
    return hidden


def remove_hidden_text(
    text: str,
    box: tuple[float, float, float, float],
    hidden: list[tuple[tuple[float, float, float, float], str]],
) -> str:
    """Remove white-on-white hidden spans without removing visible white text on colored regions."""
    if not text or not hidden:
        return text
    for region, label in hidden:
        if _overlap_ratio(box, region) < 0.4 and _overlap_ratio(region, box) < 0.4:
            continue
        pattern = r"(?<!\w)" + r"\s+".join(map(re.escape, label.split())) + r"(?!\w)"
        text = re.sub(pattern, "", text)
    return text.strip()


def _rect_intersection_area(
    a: tuple[float, float, float, float], b: tuple[float, float, float, float]
) -> float:
    ix0, iy0, ix1, iy1 = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    if ix1 <= ix0 or iy1 <= iy0:
        return 0.0
    return (ix1 - ix0) * (iy1 - iy0)


def _extract_filled_rect_tables(
    page: pymupdf.Page,
    page_dict: dict,
    existing_boxes: list[tuple[float, float, float, float]],
) -> list[tuple[tuple[float, float, float, float], list[list[str]]]]:
    """Detect borderless/shaded-cell tables constructed from filled vector rectangles.

    Handles side-by-side tables (splitting at repeated header fills/labels or large
    sub-table boundaries) so row/column/cell relationships remain intact without relying
    on stroked gridlines.
    """
    pw = float(page.rect.width or 1.0)
    ph = float(page.rect.height or 1.0)
    raw_lines: list[tuple[tuple[float, float, float, float], str]] = []
    for blk in page_dict.get("blocks", []):
        if blk.get("type", 0) != 0:
            continue
        for ln in blk.get("lines", []):
            txt = _clean_text("".join(s.get("text") or "" for s in ln.get("spans", [])))
            if not txt:
                continue
            lbox = tuple(float(v) for v in ln.get("bbox", (0, 0, 0, 0)))
            raw_lines.append((lbox, txt))

    # Candidate cell rectangles: filled, non-background, strictly cell-sized, containing text
    cells: list[tuple[tuple[float, float, float, float], tuple[float, ...] | None, str]] = []
    seen_rects: list[tuple[float, float, float, float]] = []
    for dr in page.get_drawings():
        fill = dr.get("fill")
        rect = dr.get("rect")
        if fill is None or rect is None:
            continue
        rx0, ry0, rx1, ry1 = float(rect.x0), float(rect.y0), float(rect.x1), float(rect.y1)
        rw, rh = rx1 - rx0, ry1 - ry0
        if rw < 40 or rh < 16 or rw > pw * 0.7 or rh > ph * 0.25:
            continue
        # Skip decorative off-page shapes or pure white page fills overlapping nothing smaller
        if rx0 < -10 or ry0 < -10 or rx1 > pw + 10 or ry1 > ph + 10:
            continue
        if tuple(round(v, 3) for v in fill) == (1.0, 1.0, 1.0) and (rw > pw * 0.5 or rh > ph * 0.15):
            continue
        cbox = (rx0, ry0, rx1, ry1)
        if _overlaps_any(cbox, existing_boxes, threshold=0.5):
            continue
        if _overlaps_any(cbox, seen_rects, threshold=0.85):
            continue
        # Collect text lines whose center lies inside this cell rectangle
        inside: list[tuple[float, float, str]] = []
        for lbox, txt in raw_lines:
            cx = (lbox[0] + lbox[2]) / 2
            cy = (lbox[1] + lbox[3]) / 2
            if rx0 - 3 <= cx <= rx1 + 3 and ry0 - 3 <= cy <= ry1 + 3:
                inside.append((lbox[1], lbox[0], txt))
        if not inside:
            continue
        inside.sort()
        cell_text = _clean_text(" ".join(t for _, _, t in inside))
        if not cell_text:
            continue
        seen_rects.append(cbox)
        cells.append((cbox, tuple(round(v, 2) for v in fill), cell_text))

    if len(cells) < 4:
        return []

    # Group cells into horizontal bands sharing vertical alignment (same table row).
    # Two cells belong to the same row band if their vertical intervals overlap >= 50%.
    cells.sort(key=lambda c: (c[0][1], c[0][0]))

    def _y_overlap_ratio(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
        ov = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
        min_h = max(1.0, min(a[3] - a[1], b[3] - b[1]))
        return ov / min_h

    # First group cells into column-aligned vertical stacks by x-interval (so a tall cell
    # in a right sub-table cannot merge two short rows from a left sub-table!).
    col_groups: list[list[tuple[tuple[float, float, float, float], tuple[float, ...] | None, str]]] = []
    for cell in sorted(cells, key=lambda c: (c[0][0], c[0][1])):
        placed = False
        for cg in col_groups:
            ref = cg[0][0]
            if abs(cell[0][0] - ref[0]) <= 20 and abs(cell[0][2] - ref[2]) <= 35:
                cg.append(cell)
                placed = True
                break
        if not placed:
            col_groups.append([cell])

    # Keep only column groups with >= 2 vertically stacked cells
    col_groups = [sorted(cg, key=lambda c: c[0][1]) for cg in col_groups if len(cg) >= 2]
    if len(col_groups) < 2:
        return []

    # Cluster column groups into tables: two columns belong to the same table if they
    # share nearly identical vertical bounds, matching header top y0, and sit side-by-side.
    # Also split when column header labels repeat (side-by-side tables with identical schema,
    # e.g. [Time | Dose mod] next to [Time | Dose mod]).
    col_groups.sort(key=lambda cg: (cg[0][0][1], cg[0][0][0]))
    tables_cols: list[list[list[tuple[tuple[float, float, float, float], tuple[float, ...] | None, str]]]] = []
    used: set[int] = set()

    def _same_header_text(a: str, b: str) -> bool:
        return _clean_text(a).lower() == _clean_text(b).lower()

    for i, cg in enumerate(col_groups):
        if i in used:
            continue
        hdr_y = cg[0][0][1]
        tbl_cols = [cg]
        used.add(i)
        hdr_texts = {cg[0][2].lower()}
        # Grow horizontally to the right while header aligns and column labels do not repeat
        candidates = sorted(
            [j for j in range(len(col_groups)) if j not in used],
            key=lambda j: col_groups[j][0][0][0],
        )
        for j in candidates:
            other = col_groups[j]
            last = tbl_cols[-1]
            # Must sit to the right of `last` with small horizontal gap
            gap_x = other[0][0][0] - last[0][0][2]
            if gap_x < -10 or gap_x > 40:
                continue
            # Headers must align vertically
            if abs(other[0][0][1] - hdr_y) > 12:
                continue
            # Split side-by-side tables when column header text repeats
            if other[0][2].lower() in hdr_texts:
                break
            # Must share the same overall vertical table height band (within 35pt)
            last_y1 = last[-1][0][3]
            other_y1 = other[-1][0][3]
            if abs(last_y1 - other_y1) > 45 and len(last) != len(other):
                continue
            tbl_cols.append(other)
            hdr_texts.add(other[0][2].lower())
            used.add(j)

        if len(tbl_cols) < 2:
            continue
        # Verify row alignment across columns in this table
        row_count = min(len(c) for c in tbl_cols)
        if row_count < 2:
            continue
        # Build rows using the reference column (usually the leftmost)
        if len({len(c) for c in tbl_cols}) != 1:
            # Attempt safe vertical pairing only when every cell pairs uniquely
            continue
        rows: list[list[str]] = []
        valid_pairing = True
        for r_idx in range(row_count):
            row_cells = [c[r_idx] for c in tbl_cols]
            # Every cell in a row must vertically overlap the first cell in the row
            if not all(_y_overlap_ratio(row_cells[0][0], rc[0]) >= 0.35 for rc in row_cells[1:]):
                valid_pairing = False
                break
            rows.append([rc[2] for rc in row_cells])
        if not valid_pairing or len(rows) < 2:
            continue
        bx0 = min(rc[0][0] for c in tbl_cols for rc in c)
        by0 = min(rc[0][1] for c in tbl_cols for rc in c)
        bx1 = max(rc[0][2] for c in tbl_cols for rc in c)
        by1 = max(rc[0][3] for c in tbl_cols for rc in c)
        tbox = (bx0, by0, bx1, by1)
        if _overlaps_any(tbox, existing_boxes, threshold=0.5):
            continue
        tables_cols.append(tbl_cols)
        existing_boxes.append(tbox)
        # Emit via result list below (store tuple directly)

    out: list[tuple[tuple[float, float, float, float], list[list[str]]]] = []
    for tbl_cols in tables_cols:
        row_count = len(tbl_cols[0])
        rows = [[c[r_idx][2] for c in tbl_cols] for r_idx in range(row_count)]
        bx0 = min(rc[0][0] for c in tbl_cols for rc in c)
        by0 = min(rc[0][1] for c in tbl_cols for rc in c)
        bx1 = max(rc[0][2] for c in tbl_cols for rc in c)
        by1 = max(rc[0][3] for c in tbl_cols for rc in c)
        out.append(((bx0, by0, bx1, by1), rows))
    return out


def _detect_axis_tick_blocks(
    page_items: list[tuple[float, float, int, Block, list[PdfLayoutLine]]],
) -> tuple[set[int], set[int], list[DocumentWarning]]:
    """Generically identify y-axis numeric scale ticks and x-axis tick rows in charts.

    A y-axis tick sequence is >= 4 short standalone numbers aligned in a vertical column
    (right- or left-edge within 10pt) with nearly uniform spacing and strict monotonicity.
    An x-axis tick sequence is >= 4 consecutive integers sharing a horizontal baseline.
    """
    y_tick_indices: set[int] = set()
    x_tick_indices: set[int] = set()
    num_items: list[tuple[int, float, tuple[float, float, float, float]]] = []
    for idx, (_col, _y, kind, blk, _lines) in enumerate(page_items):
        if kind != 0 or blk.type == BlockType.TABLE or blk.bbox is None:
            continue
        txt = blk.text.strip().replace(",", ".")
        if re.fullmatch(r"[+-]?\d+(?:\.\d+)?", txt):
            num_items.append((idx, float(txt), blk.bbox))

    # 1. Detect vertical y-axis scale columns (e.g. 0.7, 0.6, 0.5, ..., 0)
    used_y: set[int] = set()
    for i, (idx_i, val_i, box_i) in enumerate(num_items):
        if idx_i in used_y:
            continue
        col_members = [
            (idx_j, val_j, box_j)
            for idx_j, val_j, box_j in num_items
            if idx_j not in used_y
            and (abs(box_j[2] - box_i[2]) <= 10 or abs(box_j[0] - box_i[0]) <= 10)
        ]
        if len(col_members) < 4:
            continue
        col_members.sort(key=lambda m: m[2][1])
        vals = [m[1] for m in col_members]
        ys = [(m[2][1] + m[2][3]) / 2 for m in col_members]
        strictly_mono = all(a < b for a, b in zip(vals, vals[1:])) or all(
            a > b for a, b in zip(vals, vals[1:])
        )
        if not strictly_mono:
            continue
        dy = [b - a for a, b in zip(ys, ys[1:])]
        med_dy = sorted(dy)[len(dy) // 2]
        if med_dy <= 5:
            continue
        if all(abs(d - med_dy) <= med_dy * 0.25 for d in dy):
            for idx_m, _v, _b in col_members:
                y_tick_indices.add(idx_m)
                used_y.add(idx_m)

    # 2. Detect horizontal x-axis tick rows (e.g. '0 1 2 3 4 5 6 7' in one block)
    for idx, (_col, _y, kind, blk, _lines) in enumerate(page_items):
        if kind != 0 or blk.type == BlockType.TABLE or idx in y_tick_indices:
            continue
        toks = blk.text.split()
        if len(toks) >= 4 and all(t.isdigit() for t in toks):
            ints = [int(t) for t in toks]
            if all(b - a == 1 for a, b in zip(ints, ints[1:])):
                x_tick_indices.add(idx)

    warnings: list[DocumentWarning] = []
    if y_tick_indices:
        warnings.append(
            DocumentWarning(
                code="chart_axis_ticks_separated",
                message=(
                    f"Separated {len(y_tick_indices)} monotonic y-axis scale tick label(s) "
                    "from plotted chart data values."
                ),
                page_number=page_items[next(iter(y_tick_indices))][3].page_number,
            )
        )
    return y_tick_indices, x_tick_indices, warnings


def _extract_tables(
    page: pymupdf.Page,
) -> list[tuple[tuple[float, float, float, float], list[list[str]]]]:
    """Extract ruled tables via PyMuPDF `find_tables` with a default fallback."""
    found: list[tuple[tuple[float, float, float, float], list[list[str]]]] = []
    for strategy in ("lines_strict", "lines"):
        finder = page.find_tables(strategy=strategy)
        for tbl in getattr(finder, "tables", []):
            raw_rows = tbl.extract() or []
            cleaned = [[_clean_text(c or "") for c in row] for row in raw_rows]
            cleaned = [row for row in cleaned if any(row)]
            if len(cleaned) < 2:
                continue
            # Drop empty columns
            col_indices = [idx for idx, col in enumerate(zip(*cleaned, strict=False)) if any(col)]
            if not col_indices:
                continue
            compact = [[row[idx] for idx in col_indices] for row in cleaned]
            box = (float(tbl.bbox[0]), float(tbl.bbox[1]), float(tbl.bbox[2]), float(tbl.bbox[3]))
            if _overlaps_any(box, [b for b, _ in found], threshold=0.6):
                continue
            found.append((box, compact))
    return found


def _is_heading_line(text: str, height: float, body_height: float, bold: bool) -> bool:
    if len(text) > 120 or not text:
        return False
    if text.endswith((".", "!", "?", ";")):
        return False
    if re.match(r"^\d+(?:\.\d+){0,2}[.)]?\s+[A-Za-z]", text):
        return True
    return (bold and height >= body_height * 0.98) or (
        body_height > 0 and height >= body_height * 1.2
    )


def extract_pdf_bytes(
    pdf_bytes: bytes,
    *,
    document_id: str,
    config: PdfExtractConfig,
) -> PdfExtractOutput:
    """Synchronous PyMuPDF extraction producing NormalizedDocument + PdfLayout."""
    if not pdf_bytes:
        raise ToolInputError("PDF payload is empty", code="EMPTY_PDF")
    if len(pdf_bytes) > config.max_file_bytes:
        raise ToolInputError(
            f"PDF size ({len(pdf_bytes)} bytes) exceeds max_file_bytes ({config.max_file_bytes})",
            code="PDF_TOO_LARGE",
        )

    try:
        doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:
        raise ToolInputError(f"Unreadable or malformed PDF: {exc}", code="INVALID_PDF") from exc

    with doc:
        if not doc.is_pdf or doc.needs_pass:
            raise ToolInputError("Input must be an unencrypted readable PDF", code="INVALID_PDF")

        total_pages = doc.page_count
        limit = min(total_pages, config.max_pages)
        truncated = total_pages > config.max_pages
        warnings: list[DocumentWarning] = []
        if truncated:
            warnings.append(
                DocumentWarning(
                    code="max_pages_truncated",
                    message=(
                        f"PDF has {total_pages} pages; extraction stopped "
                        f"at max_pages={config.max_pages}."
                    ),
                )
            )

        pages: list[Page] = []
        reading_order: list[str] = []
        lines_by_block: dict[str, list[PdfLayoutLine]] = {}
        columns_by_block: dict[str, Literal[1, 2]] = {}

        for page_idx in range(limit):
            page = doc[page_idx]
            page_num = page_idx + 1
            pw = float(page.rect.width or 1.0)
            ph = float(page.rect.height or 1.0)

            page_dict = page.get_text(
                "dict", flags=pymupdf.TEXTFLAGS_DICT | pymupdf.TEXT_COLLECT_STYLES, sort=True
            )
            hidden = hidden_white_text(page, page_dict) if config.filter_hidden_white_text else []

            tables = _extract_tables(page) if config.detect_tables else []
            table_boxes = [box for box, _ in tables]
            shaded_tables = (
                _extract_filled_rect_tables(page, page_dict, list(table_boxes))
                if config.detect_tables
                else []
            )
            if shaded_tables:
                tables.extend(shaded_tables)
                table_boxes = [box for box, _ in tables]

            # When a page has structured tables extracted from filled vector cells, order
            # non-table elements using band-aware vertical ordering (preventing a narrow
            # gap inside a side-by-side table from pushing its right column after lower sections).
            regions = [page.rect] if shaded_tables else column_regions(page)
            page_items: list[tuple[float, float, int, Block, list[PdfLayoutLine]]] = []

            # Collect text blocks per column region in reading order
            all_heights: list[float] = []
            for raw_blk in page_dict.get("blocks", []):
                if raw_blk.get("type", 0) != 0:
                    continue
                for raw_ln in raw_blk.get("lines", []):
                    for sp in raw_ln.get("spans", []):
                        sz = float(sp.get("size") or 0.0)
                        if sz > 0:
                            all_heights.append(sz / ph)
            all_heights.sort()
            body_h = all_heights[len(all_heights) // 2] if all_heights else 0.012

            for col_idx, clip in enumerate(regions):
                clipped_dict = page.get_text(
                    "dict",
                    flags=pymupdf.TEXTFLAGS_DICT | pymupdf.TEXT_COLLECT_STYLES,
                    clip=clip,
                    sort=True,
                )
                for raw_blk in clipped_dict.get("blocks", []):
                    if raw_blk.get("type", 0) != 0:
                        continue
                    blk_box = tuple(float(v) for v in raw_blk.get("bbox", (0, 0, 0, 0)))
                    if _overlaps_any(blk_box, table_boxes, threshold=0.5):
                        continue

                    blk_lines: list[PdfLayoutLine] = []
                    seen_line_keys: list[tuple[str, tuple[float, float, float, float]]] = []
                    for raw_ln in raw_blk.get("lines", []):
                        spans = raw_ln.get("spans") or []
                        text = _clean_text("".join(s.get("text") or "" for s in spans))
                        lbox = tuple(float(v) for v in raw_ln.get("bbox", blk_box))
                        if hidden:
                            text = remove_hidden_text(text, lbox, hidden)
                        if not text:
                            continue
                        if _overlaps_any(lbox, table_boxes, threshold=0.5):
                            continue
                        if any(
                            prev_txt == text
                            and (
                                _overlap_ratio(lbox, prev_box) >= 0.7
                                or _overlap_ratio(prev_box, lbox) >= 0.7
                            )
                            for prev_txt, prev_box in seen_line_keys
                        ):
                            continue
                        seen_line_keys.append((text, lbox))
                        span_sizes = [float(s.get("size") or 0.0) for s in spans]
                        line_h = max(max(span_sizes, default=10.0) / ph, 1e-4)
                        is_bold = bool(spans) and all(
                            bool(int(s.get("flags") or 0) & pymupdf.TEXT_FONT_BOLD)
                            or "bold" in (s.get("font") or "").lower()
                            for s in spans
                            if (s.get("text") or "").strip()
                        )
                        blk_lines.append(
                            PdfLayoutLine(
                                text=text,
                                x=max(0.0, (lbox[0] - page.rect.x0) / pw),
                                y=max(0.0, (lbox[1] - page.rect.y0) / ph),
                                height=line_h,
                                bold=is_bold,
                            )
                        )
                    if not blk_lines:
                        continue
                    joined_text = "\n".join(ln.text for ln in blk_lines)
                    first_ln = blk_lines[0]
                    is_hdr = len(blk_lines) <= 2 and _is_heading_line(
                        joined_text, first_ln.height, body_h, first_ln.bold
                    )
                    btype = BlockType.HEADING if is_hdr else BlockType.PARAGRAPH
                    hlevel = 1 if is_hdr else None
                    # Assign block_id after ordering
                    placeholder = Block(
                        block_id="__pending__",
                        type=btype,
                        text=joined_text,
                        page_number=page_num,
                        bbox=(blk_box[0], blk_box[1], blk_box[2], blk_box[3]),
                        heading_level=hlevel,
                    )
                    page_items.append((float(col_idx), first_ln.y, 0, placeholder, blk_lines))

            # Add table blocks positioned in their column & y coordinate
            for tbox, trows in tables:
                col_idx = next(
                    (i for i, clip in enumerate(regions) if tbox[0] < clip.x1),
                    max(0, len(regions) - 1),
                )
                ttext = "\n".join("\t".join(r) for r in trows)
                ty = (tbox[1] - page.rect.y0) / ph
                t_placeholder = Block(
                    block_id="__pending__",
                    type=BlockType.TABLE,
                    text=ttext,
                    page_number=page_num,
                    bbox=tbox,
                    table_rows=trows,
                )
                t_lines = [
                    PdfLayoutLine(
                        text="\t".join(r),
                        x=max(0.0, (tbox[0] - page.rect.x0) / pw),
                        y=max(0.0, ty),
                        height=max(body_h, 0.01),
                        bold=(idx == 0),
                    )
                    for idx, r in enumerate(trows)
                ]
                page_items.append((float(col_idx), ty, 1, t_placeholder, t_lines))

            # Order column-first, then top-to-bottom (when shaded multi-table layout used
            # full-page region, sort strictly top-to-bottom by row band then left-to-right).
            def _sort_key(item: tuple[float, float, int, Block, list[PdfLayoutLine]]):
                if shaded_tables:
                    return (round(item[1] * 25), item[3].bbox[0] if item[3].bbox else 0.0, item[2])
                return (item[0], item[1], item[2])

            page_items.sort(key=_sort_key)

            # Generically distinguish chart y-axis scale ticks and x-axis tick rows from
            # plotted dosage/data labels so downstream LLMs do not mistake an axis tick
            # (e.g. '0.7' at the top of a y-axis) for an actual plotted bar value.
            if config.detect_ambiguities:
                y_ticks, x_ticks, tick_warnings = _detect_axis_tick_blocks(page_items)
                if y_ticks or x_ticks:
                    warnings.extend(tick_warnings)
                    rebuilt_items: list[tuple[float, float, int, Block, list[PdfLayoutLine]]] = []
                    y_vals_collected: list[tuple[float, str, tuple[float, float, float, float]]] = []
                    for idx, item_t in enumerate(page_items):
                        if idx in y_ticks:
                            bx = item_t[3].bbox or (0.0, 0.0, 0.0, 0.0)
                            y_vals_collected.append((float(item_t[3].text.strip().replace(",", ".")), item_t[3].text.strip(), bx))
                        elif idx in x_ticks:
                            blk = item_t[3]
                            labeled = blk.model_copy(
                                update={"text": f"[Chart x-axis scale ticks: {blk.text.strip()}]"}
                            )
                            rebuilt_items.append((item_t[0], item_t[1], item_t[2], labeled, item_t[4]))
                        else:
                            rebuilt_items.append(item_t)
                    if y_vals_collected:
                        y_vals_collected.sort(key=lambda v: v[0])
                        min_bx0 = min(b[2][0] for b in y_vals_collected)
                        min_by0 = min(b[2][1] for b in y_vals_collected)
                        max_bx1 = max(b[2][2] for b in y_vals_collected)
                        max_by1 = max(b[2][3] for b in y_vals_collected)
                        scale_txt = (
                            "[Chart y-axis scale ticks (not plotted values): "
                            + ", ".join(v[1] for v in y_vals_collected)
                            + "]"
                        )
                        scale_blk = Block(
                            block_id="__pending__",
                            type=BlockType.PARAGRAPH,
                            text=scale_txt,
                            page_number=page_num,
                            bbox=(min_bx0, min_by0, max_bx1, max_by1),
                        )
                        scale_line = PdfLayoutLine(
                            text=scale_txt,
                            x=max(0.0, (min_bx0 - page.rect.x0) / pw),
                            y=max(0.0, (min_by0 - page.rect.y0) / ph),
                            height=max(body_h, 0.01),
                            bold=False,
                        )
                        rebuilt_items.append((0.0, (min_by0 - page.rect.y0) / ph, 0, scale_blk, [scale_line]))
                        rebuilt_items.sort(key=_sort_key)
                    page_items = rebuilt_items

            page_blocks: list[Block] = []
            for blk_num, (col_f, _y, _kind, blk, blk_lines) in enumerate(page_items, start=1):
                bid = f"p{page_num}_b{blk_num}"
                final_blk = blk.model_copy(update={"block_id": bid})
                page_blocks.append(final_blk)
                reading_order.append(bid)
                lines_by_block[bid] = blk_lines
                columns_by_block[bid] = 1 if int(col_f) == 0 else 2

            # Detect image-only / non-readable scanned page
            if not page_blocks and (page.get_images(full=True) or config.ocr == "auto"):
                if page.get_images(full=True):
                    warnings.append(
                        DocumentWarning(
                            code="image_only_no_readable_text",
                            message=(
                                f"Page {page_num} contains image content with no extractable text "
                                "(OCR not available in offline extractor)."
                            ),
                            page_number=page_num,
                        )
                    )
                else:
                    warnings.append(
                        DocumentWarning(
                            code="empty_page",
                            message=f"Page {page_num} yielded no readable text blocks.",
                            page_number=page_num,
                        )
                    )

            # Ambiguity detection: unbound ratios without product labels
            if config.detect_ambiguities:
                ratio_lines = [
                    ln
                    for blk in page_blocks
                    if blk.type != BlockType.TABLE
                    for ln in lines_by_block.get(blk.block_id, [])
                    if _RATIO_RE.match(ln.text.strip())
                ]
                if len(ratio_lines) >= 2:
                    warnings.append(
                        DocumentWarning(
                            code="unlabeled_graphic_comparison",
                            message=(
                                f"Page {page_num} contains standalone ratio figures "
                                f"({len(ratio_lines)}) that may rely on graphic attribution."
                            ),
                            page_number=page_num,
                        )
                    )
                numeric_chart = [
                    ln
                    for blk in page_blocks
                    if blk.type != BlockType.TABLE
                    for ln in lines_by_block.get(blk.block_id, [])
                    if _NUMERIC_CHART_RE.match(ln.text.strip())
                ]
                if len(numeric_chart) >= 6:
                    warnings.append(
                        DocumentWarning(
                            code="unstructured_chart_values",
                            message=(
                                f"Page {page_num} contains {len(numeric_chart)} standalone "
                                "numeric chart values outside tables."
                            ),
                            page_number=page_num,
                        )
                    )

            pages.append(
                Page(
                    page_number=page_num,
                    width=pw,
                    height=ph,
                    blocks=page_blocks,
                )
            )

        norm_doc = NormalizedDocument(
            document_id=document_id,
            page_count=len(pages),
            pages=pages,
            reading_order=reading_order,
            extractor=ExtractorInfo(name="pymupdf", version=pymupdf.__version__),
            warnings=warnings,
        )
        layout = PdfLayout(
            document_id=document_id,
            lines_by_block=lines_by_block,
            columns_by_block=columns_by_block,
        )
        return PdfExtractOutput(
            document=norm_doc,
            layout=layout,
            truncated=truncated,
            total_pages=total_pages,
            extracted_pages=len(pages),
        )
