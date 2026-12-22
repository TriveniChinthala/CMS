"""Extract ordered text blocks from a promotional PDF.

Preferred path: ``unstructured`` (``strategy="fast"``) — real layout analysis
that yields semantically segmented elements (Title / NarrativeText /
ListItem), so a leaflet doesn't collapse into one page-sized block the way the
geometric line-merging fallback can. Falls back to the original pdfplumber
merger when ``unstructured`` is not installed.

``strategy="fast"`` on purpose: our PDFs are digital-native; ``hi_res`` would
pull in a vision model stack (detectron2/tesseract) for no benefit here.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Callable

try:
    import pdfplumber
except ImportError:  # pragma: no cover - environment guard
    pdfplumber = None

if TYPE_CHECKING:
    import pdfplumber as _pdfplumber

log = logging.getLogger(__name__)

_LINE_Y_TOLERANCE = 3.0
_PARAGRAPH_GAP_RATIO = 1.6

# PaddleOCR lazy-loading cache
_PADDLEOCR_CACHE: Any | None | type(Ellipsis) = None  # None=not loaded, ...=failed, object=loaded


@dataclass
class ContentBlock:
    """A single extracted block of promotional text.

    ``id`` is stable within a document (e.g. ``b0``, ``b1`` ...) so downstream
    classification and check results can reference it. ``element_type`` is the
    unstructured element class name (``Title``, ``NarrativeText``, ...) when
    that extractor produced the block; ``None`` from the pdfplumber fallback.
    ``extractor`` identifies which extraction method produced this block
    (for traceability and debugging).
    """

    id: str
    text: str
    page: int
    bbox: tuple[float, float, float, float] | None = None
    element_type: str | None = None
    extractor: str | None = None  # "unstructured" | "pdfplumber" | "paddleocr" | None


def _load_partition_pdf() -> Callable[..., list[Any]] | None:
    """Return ``unstructured.partition.pdf.partition_pdf`` if installed."""
    try:
        from unstructured.partition.pdf import partition_pdf
    except ImportError:
        return None
    return partition_pdf


def extract_blocks(pdf_path: str) -> list[ContentBlock]:
    """Read ``pdf_path`` and return ordered :class:`ContentBlock` objects.

    Reading order is preserved; each block gets a stable ``b{n}`` id.
    
    Extraction path is determined by OCR_BACKEND setting:
    - "auto": Conservative detection routes clearly scanned PDFs to PaddleOCR,
              others to unstructured → pdfplumber (existing default path)
    - "unstructured": Force unstructured (no fallback)
    - "pdfplumber": Force pdfplumber
    - "paddleocr": Force PaddleOCR (raises on failure)
    """
    from mlr_backend.core.config import get_settings
    settings = get_settings()
    backend = settings.ocr_backend.lower().strip()
    
    # Forced backend modes
    if backend == "unstructured":
        partition_pdf = _load_partition_pdf()
        if partition_pdf is None:
            raise RuntimeError("unstructured package not installed")
        return _extract_with_unstructured(pdf_path, partition_pdf)
    
    if backend == "pdfplumber":
        return _extract_with_pdfplumber(pdf_path)
    
    if backend == "paddleocr":
        # Forced mode: no fallback, raise on failure
        engine = _load_paddleocr()
        if engine is None:
            raise RuntimeError("PaddleOCR could not be loaded")
        return _extract_with_paddleocr(pdf_path, engine)
    
    # AUTO mode: smart routing with fallback chain
    if backend != "auto":
        log.warning(f"Unknown OCR_BACKEND '{backend}', defaulting to 'auto'")
    
    # Classify PDF type (conservative, cheap detection)
    pdf_type = classify_pdf_type(pdf_path)
    log.info(f"PDF classified as: {pdf_type}")
    
    if pdf_type == "scanned":
        # Try PaddleOCR first for clearly scanned documents
        if not settings.ocr_dry_run:
            engine = _load_paddleocr()
            if engine is not None:
                try:
                    log.info("Using PaddleOCR for scanned document")
                    return _extract_with_paddleocr(pdf_path, engine)
                except Exception:
                    log.warning("PaddleOCR extraction failed; falling back to existing path", exc_info=True)
            else:
                log.warning("PaddleOCR unavailable; falling back to existing path")
        else:
            log.info("OCR_DRY_RUN=true: would use PaddleOCR, falling back to existing path")
    
    # Check if the text PDF is confidently simple and digital-native
    if pdf_type == "text":
        if _is_pdf_simple_digital(pdf_path):
            try:
                log.info("Confidently simple digital-native PDF; using PyMuPDF fast path")
                return _extract_with_pymupdf(pdf_path)
            except Exception:
                log.warning("PyMuPDF fast path extraction failed; falling back to existing path", exc_info=True)
        else:
            log.info("PDF has complex layout or formatting; using default fallback chain")

    # Default path: unstructured → pdfplumber (unchanged)
    partition_pdf = _load_partition_pdf()
    if partition_pdf is not None:
        return _extract_with_unstructured(pdf_path, partition_pdf)
    log.info("unstructured not installed; using the pdfplumber fallback extractor")
    return _extract_with_pdfplumber(pdf_path)


def _is_pdf_simple_digital(pdf_path: str) -> bool:
    """Return True if the PDF is confidently a simple, single-column, digital-native text PDF.
    
    OPTIMIZATION V2: Further relaxed for promotional materials with headers/titles.
    - Increased block count threshold 30 → 80 (promotional PDFs have many small blocks)
    - Smarter multi-column detection: ignore small header/title blocks
    - Only reject true multi-column body text layouts
    """
    try:
        import fitz
    except ImportError:
        log.warning("PyMuPDF (fitz) not installed; cannot verify if simple digital")
        return False

    try:
        doc = fitz.open(pdf_path)
        if len(doc) == 0:
            doc.close()
            return False

        for page in doc:
            # Check rotation
            if page.rotation != 0:
                log.debug(f"Page {page.number} has rotation {page.rotation}")
                doc.close()
                return False

            blocks = page.get_text("blocks")
            text_blocks = [b for b in blocks if b[6] == 0 and b[4].strip()]

            # OPTIMIZATION V2: Relaxed threshold 50 → 80 (promotional PDFs have many blocks)
            if len(text_blocks) > 80:
                log.debug(f"Page {page.number} has too many text blocks ({len(text_blocks)} > 80)")
                doc.close()
                return False

            # Check for TRUE multi-column layouts (side-by-side body text)
            # Ignore small blocks (likely headers/titles) and only check body text
            page_width = page.rect.width
            page_height = page.rect.height
            
            # Filter to "body text" blocks (ignore small headers/footers)
            body_blocks = []
            for b in text_blocks:
                block_height = b[3] - b[1]
                block_width = b[2] - b[0]
                text_length = len(b[4].strip())
                
                # Body text has: reasonable size + meaningful content
                # Skip tiny blocks (headers, page numbers, footers)
                if block_height > 10 and block_width > page_width * 0.15 and text_length > 20:
                    body_blocks.append(b)
            
            # Check for side-by-side body text (true multi-column)
            multi_column_found = False
            for i in range(len(body_blocks)):
                if multi_column_found:
                    break
                for j in range(i + 1, len(body_blocks)):
                    b1 = body_blocks[i]
                    b2 = body_blocks[j]

                    # Vertical overlap check (overlapping y-ranges means side-by-side)
                    y_overlap = min(b1[3], b2[3]) - max(b1[1], b2[1])
                    
                    # Significant vertical overlap = side-by-side candidates
                    if y_overlap > max(15, (b1[3] - b1[1]) * 0.3):
                        # Check horizontal separation
                        # Calculate center-to-center distance
                        b1_center_x = (b1[0] + b1[2]) / 2
                        b2_center_x = (b2[0] + b2[2]) / 2
                        horizontal_distance = abs(b1_center_x - b2_center_x)
                        
                        # True multi-column: blocks separated by >30% of page width
                        # This allows side-by-side short headers but rejects multi-column body
                        if horizontal_distance > page_width * 0.3:
                            log.debug(
                                f"Page {page.number} has true multi-column layout: "
                                f"blocks at x={b1_center_x:.1f}, x={b2_center_x:.1f}, "
                                f"distance={horizontal_distance:.1f} (>{page_width * 0.3:.1f})"
                            )
                            multi_column_found = True
                            break
            
            if multi_column_found:
                doc.close()
                return False

            # Check line direction (rotated text) - keep existing check
            p_dict = page.get_text("dict")
            for block in p_dict.get("blocks", []):
                if block.get("type") == 0:
                    for line in block.get("lines", []):
                        direction = line.get("dir", (1.0, 0.0))
                        if abs(direction[0] - 1.0) > 0.01 or abs(direction[1]) > 0.01:
                            log.debug(f"Page {page.number} has rotated text direction {direction}")
                            doc.close()
                            return False

        doc.close()
        log.info("PDF passed simple digital-native checks; using PyMuPDF fast path")
        return True
    except Exception:
        log.exception("Error checking if PDF is simple digital")
        return False


def _extract_with_pymupdf(pdf_path: str) -> list[ContentBlock]:
    """Extract ordered text blocks using PyMuPDF fast path."""
    import fitz
    blocks: list[ContentBlock] = []

    doc = fitz.open(pdf_path)
    for page in doc:
        page_number = page.number + 1
        page_blocks = page.get_text("blocks", sort=True)
        for b in page_blocks:
            # b: (x0, y0, x1, y1, "text", block_no, block_type)
            if b[6] == 0:  # text block
                text = " ".join(b[4].split()).strip()
                if not text:
                    continue
                bbox = (float(b[0]), float(b[1]), float(b[2]), float(b[3]))
                blocks.append(
                    ContentBlock(
                        id=f"b{len(blocks)}",
                        text=text,
                        page=page_number,
                        bbox=bbox,
                        extractor="pymupdf",
                    )
                )
    doc.close()
    return blocks


def _extract_with_unstructured(
    pdf_path: str, partition_pdf: Callable[..., list[Any]]
) -> list[ContentBlock]:
    """Layout-aware extraction via unstructured's fast strategy."""
    elements = partition_pdf(filename=pdf_path, strategy="fast")
    blocks: list[ContentBlock] = []
    for element in elements:
        text = " ".join(str(element).split())
        if not text:
            continue
        metadata = getattr(element, "metadata", None)
        page = getattr(metadata, "page_number", None) or 1
        blocks.append(
            ContentBlock(
                id=f"b{len(blocks)}",
                text=text,
                page=int(page),
                bbox=_bbox_from_coordinates(getattr(metadata, "coordinates", None)),
                element_type=type(element).__name__,
                extractor="unstructured",
            )
        )
    return blocks


def _bbox_from_coordinates(
    coordinates: Any,
) -> tuple[float, float, float, float] | None:
    """Map unstructured coordinate points to the (x0, top, x1, bottom) tuple."""
    points = getattr(coordinates, "points", None)
    if not points:
        return None
    try:
        xs = [float(p[0]) for p in points]
        ys = [float(p[1]) for p in points]
    except (TypeError, ValueError, IndexError):
        return None
    return (min(xs), min(ys), max(xs), max(ys))


def _extract_with_pdfplumber(pdf_path: str) -> list[ContentBlock]:
    """Original geometric line-merging extraction (fallback)."""
    if pdfplumber is None:
        raise RuntimeError(
            "PDF extraction requires either the 'unstructured' or the "
            "'pdfplumber' package. Install one of them, e.g.: "
            "pip install \"unstructured[pdf]\""
        )

    blocks: list[ContentBlock] = []

    with pdfplumber.open(pdf_path) as pdf:
        for page_number, page in enumerate(pdf.pages, start=1):
            for text, bbox in _extract_page_items(page):
                clean_text = " ".join(text.split())
                if not clean_text:
                    continue

                blocks.append(
                    ContentBlock(
                        id=f"b{len(blocks)}",
                        text=clean_text,
                        page=page_number,
                        bbox=bbox,
                        extractor="pdfplumber",
                    )
                )

    return blocks


def _extract_page_items(
    page: "_pdfplumber.page.Page",
) -> list[tuple[str, tuple[float, float, float, float]]]:
    """Ordered ``(text, bbox)`` items for a page.

    Genuine tables are extracted as STRUCTURED rows - each row's cells joined into
    one statement (so "Initial doses" + "300 mg IV ..." becomes one dosing line)
    instead of a run-on. Those table regions are then excluded from the word-based
    line extraction so the same text is not emitted twice. Items are returned in
    top-to-bottom reading order.
    """
    items: list[tuple[float, str, tuple[float, float, float, float]]] = []

    tables = _real_tables(page)
    exclude = [bbox for _rows, bbox in tables]
    for rows, bbox in tables:
        for row in rows:
            cells = [" ".join(str(c).split()) for c in row if c and str(c).strip()]
            if cells:
                items.append((bbox[1], " ".join(cells), bbox))

    lines = _extract_ordered_lines(page, exclude=exclude)
    for text, bbox in _merge_lines_into_blocks(lines):
        items.append((bbox[1], text, bbox))

    items.sort(key=lambda item: item[0])
    return [(text, bbox) for _top, text, bbox in items]


def _real_tables(
    page: "_pdfplumber.page.Page",
) -> list[tuple[list[list], tuple[float, float, float, float]]]:
    """Detect genuine label/value or grid tables on the page.

    Only tables with at least two rows that each have two or more filled cells are
    treated as real - this captures dosing and adverse-reaction tables while
    ignoring spurious single-column "tables" (e.g. a header band), which are left
    to normal text extraction.
    """
    out: list[tuple[list[list], tuple[float, float, float, float]]] = []
    try:
        found = page.find_tables()
    except Exception:  # pragma: no cover - pdfplumber edge cases
        return out
    for table in found:
        try:
            rows = table.extract()
        except Exception:  # pragma: no cover
            continue
        data_rows = sum(
            1 for row in rows if sum(1 for c in row if c and str(c).strip()) >= 2
        )
        if data_rows >= 2:
            out.append((rows, table.bbox))
    return out


def _word_in_any_bbox(
    word: dict[str, Any], bboxes: list[tuple[float, float, float, float]]
) -> bool:
    """True if a word's centre falls inside any of the given table bounding boxes."""
    cx = (float(word["x0"]) + float(word["x1"])) / 2
    cy = (float(word["top"]) + float(word["bottom"])) / 2
    return any(
        x0 <= cx <= x1 and top <= cy <= bottom for x0, top, x1, bottom in bboxes
    )


def _extract_ordered_lines(
    page: "_pdfplumber.page.Page",
    exclude: list[tuple[float, float, float, float]] | None = None,
) -> list[tuple[str, tuple[float, float, float, float]]]:
    """Extract word-based lines sorted top-to-bottom, then left-to-right.

    Words whose centre falls inside an ``exclude`` bounding box (a table region
    already captured as structured rows) are dropped to avoid double extraction.
    """
    words = page.extract_words(
        keep_blank_chars=False,
        use_text_flow=False,
        x_tolerance=2,
        y_tolerance=3,
    )
    if not words:
        return []
    if exclude:
        words = [word for word in words if not _word_in_any_bbox(word, exclude)]
        if not words:
            return []

    sorted_words = sorted(
        words,
        key=lambda word: (
            round(float(word["top"]) / _LINE_Y_TOLERANCE),
            float(word["x0"]),
        ),
    )

    line_groups: list[list[dict[str, Any]]] = []
    for word in sorted_words:
        if not line_groups:
            line_groups.append([word])
            continue

        current_top = float(word["top"])
        previous_top = sum(float(item["top"]) for item in line_groups[-1]) / len(
            line_groups[-1]
        )
        if abs(current_top - previous_top) <= _LINE_Y_TOLERANCE:
            line_groups[-1].append(word)
        else:
            line_groups.append([word])

    lines: list[tuple[str, tuple[float, float, float, float]]] = []
    for group in line_groups:
        ordered_group = sorted(group, key=lambda word: float(word["x0"]))
        text = " ".join(str(word["text"]) for word in ordered_group).strip()
        if not text:
            continue

        lines.append((text, _bbox_from_words(ordered_group)))

    return sorted(lines, key=lambda line: (line[1][1], line[1][0]))


def _merge_lines_into_blocks(
    lines: list[tuple[str, tuple[float, float, float, float]]],
) -> list[tuple[str, tuple[float, float, float, float]]]:
    """Merge adjacent lines that appear to belong to the same text block."""
    if not lines:
        return []

    blocks: list[tuple[list[str], tuple[float, float, float, float]]] = []
    for text, bbox in lines:
        if not blocks:
            blocks.append(([text], bbox))
            continue

        previous_text, previous_bbox = blocks[-1]
        previous_height = max(previous_bbox[3] - previous_bbox[1], 1.0)
        vertical_gap = bbox[1] - previous_bbox[3]
        same_column = abs(bbox[0] - previous_bbox[0]) <= previous_height

        if 0 <= vertical_gap <= previous_height * _PARAGRAPH_GAP_RATIO and same_column:
            previous_text.append(text)
            blocks[-1] = (previous_text, _merge_bboxes(previous_bbox, bbox))
        else:
            blocks.append(([text], bbox))

    return [(" ".join(text_parts), bbox) for text_parts, bbox in blocks]


def _bbox_from_words(words: list[dict[str, Any]]) -> tuple[float, float, float, float]:
    """Return a single bounding box from pdfplumber word dictionaries."""
    return (
        min(float(word["x0"]) for word in words),
        min(float(word["top"]) for word in words),
        max(float(word["x1"]) for word in words),
        max(float(word["bottom"]) for word in words),
    )


def _merge_bboxes(
    first: tuple[float, float, float, float],
    second: tuple[float, float, float, float],
) -> tuple[float, float, float, float]:
    """Return the union of two PDF bounding boxes."""
    return (
        min(first[0], second[0]),
        min(first[1], second[1]),
        max(first[2], second[2]),
        max(first[3], second[3]),
    )



# ---------------------------------------------------------------------------
# PaddleOCR Integration (V1: plain OCR, no layout/table analysis)
# ---------------------------------------------------------------------------


def classify_pdf_type(pdf_path: str) -> str:
    """Conservative 2-way classification: "text" or "scanned".
    
    Uses PyMuPDF to count characters in the native text layer per page.
    Only classifies as "scanned" if ≥70% of pages have essentially no text layer.
    This conservative threshold minimizes false positives (routing normal PDFs to OCR).
    
    Returns:
        "text": Normal digital PDF (existing unstructured → pdfplumber path)
        "scanned": Clearly image-heavy/scanned PDF (route to PaddleOCR)
    """
    try:
        import fitz  # PyMuPDF
    except ImportError:
        log.warning("PyMuPDF (fitz) not installed; assuming PDF is 'text'")
        return "text"
    
    from mlr_backend.core.config import get_settings
    settings = get_settings()
    
    try:
        doc = fitz.open(pdf_path)
        total_pages = len(doc)
        if total_pages == 0:
            return "text"
        
        image_only_pages = 0
        for page in doc:
            text = page.get_text()
            char_count = len(text.strip())
            if char_count < settings.ocr_text_density_threshold:
                image_only_pages += 1
        
        doc.close()
        
        scanned_ratio = image_only_pages / total_pages
        if scanned_ratio >= settings.ocr_scanned_page_ratio:
            return "scanned"
        return "text"
        
    except Exception:
        log.exception("PDF type classification failed; assuming 'text'")
        return "text"


def _load_paddleocr() -> Any | None:
    """Lazy-load PaddleOCR engine (singleton pattern).
    
    Returns:
        PaddleOCR instance if successfully loaded
        None if unavailable or load failed
    """
    global _PADDLEOCR_CACHE
    
    # Check cache
    if _PADDLEOCR_CACHE is ...:  # Failed previously
        return None
    if _PADDLEOCR_CACHE is not None:
        return _PADDLEOCR_CACHE
    
    # Attempt to load
    try:
        from paddleocr import PaddleOCR
        from mlr_backend.core.config import get_settings
        settings = get_settings()
        
        log.info("Loading PaddleOCR engine (use_gpu=%s)...", settings.paddleocr_use_gpu)
        engine = PaddleOCR(
            lang="en",
            use_angle_cls=True,
            use_gpu=settings.paddleocr_use_gpu,
            show_log=False,
        )
        _PADDLEOCR_CACHE = engine
        log.info("PaddleOCR engine loaded successfully")
        return engine
        
    except ImportError:
        log.warning("PaddleOCR not installed; OCR extraction unavailable")
        _PADDLEOCR_CACHE = ...
        return None
    except Exception:
        log.exception("PaddleOCR could not be loaded")
        _PADDLEOCR_CACHE = ...
        return None


def _extract_with_paddleocr(pdf_path: str, engine: Any) -> list[ContentBlock]:
    """Extract text from PDF using PaddleOCR.
    
    V1: Plain OCR only (detection + recognition), no layout/table analysis.
    Each detected text line becomes one ContentBlock.
    """
    # Convert PDF pages to images
    page_images = _pdf_to_images(pdf_path)
    if not page_images:
        raise RuntimeError("Failed to convert PDF pages to images")
    
    # Run OCR on each page
    log.info(f"Running PaddleOCR on {len(page_images)} page(s)...")
    page_results = []
    for page_idx, img in enumerate(page_images, start=1):
        try:
            result = engine.ocr(img, cls=True)
            page_results.append(result[0] if result and result[0] else [])
        except Exception:
            log.exception(f"PaddleOCR failed on page {page_idx}; skipping")
            page_results.append([])
    
    # Convert to ContentBlocks
    return _paddleocr_result_to_blocks(page_results)


def _pdf_to_images(pdf_path: str) -> list[Any]:
    """Convert PDF pages to images using PyMuPDF.
    
    Returns list of PIL Images (or numpy arrays compatible with PaddleOCR).
    """
    try:
        import fitz  # PyMuPDF
        from PIL import Image
        import io
    except ImportError:
        log.error("PyMuPDF (fitz) or PIL not installed; cannot convert PDF to images")
        return []
    
    try:
        doc = fitz.open(pdf_path)
        images = []
        for page_num in range(len(doc)):
            page = doc.load_page(page_num)
            # Render at 200 DPI for good OCR quality
            pix = page.get_pixmap(matrix=fitz.Matrix(200/72, 200/72))
            img_data = pix.tobytes("png")
            img = Image.open(io.BytesIO(img_data))
            images.append(img)
        doc.close()
        return images
    except Exception:
        log.exception("Failed to convert PDF to images")
        return []


def _paddleocr_result_to_blocks(page_results: list[list]) -> list[ContentBlock]:
    """Convert PaddleOCR results to ContentBlock list.
    
    Args:
        page_results: List of per-page OCR results
            Each page result is a list of detections: [[bbox, (text, confidence)], ...]
    
    Returns:
        List of ContentBlock objects
    """
    blocks: list[ContentBlock] = []
    
    for page_idx, page_lines in enumerate(page_results, start=1):
        if not page_lines:
            continue
        
        for detection in page_lines:
            if not detection or len(detection) < 2:
                continue
            
            bbox_points, text_info = detection[0], detection[1]
            
            # Extract text (text_info is typically (text, confidence))
            if isinstance(text_info, (list, tuple)) and len(text_info) >= 1:
                text = str(text_info[0])
            else:
                text = str(text_info)
            
            clean_text = text.strip()
            if not clean_text:
                continue
            
            # Normalize bbox from polygon to (x0, y0, x1, y1)
            bbox = _normalize_bbox(bbox_points)
            
            blocks.append(
                ContentBlock(
                    id=f"b{len(blocks)}",
                    text=clean_text,
                    page=page_idx,
                    bbox=bbox,
                    element_type="OCR",
                    extractor="paddleocr",
                )
            )
    
    return blocks


def _normalize_bbox(bbox_points: Any) -> tuple[float, float, float, float] | None:
    """Normalize PaddleOCR bbox polygon to (x0, y0, x1, y1) tuple.
    
    PaddleOCR returns bbox as [[x0,y0], [x1,y1], [x2,y2], [x3,y3]] polygon.
    Convert to (min_x, min_y, max_x, max_y) format.
    """
    try:
        if not bbox_points or len(bbox_points) < 2:
            return None
        
        xs = [float(p[0]) for p in bbox_points]
        ys = [float(p[1]) for p in bbox_points]
        
        return (min(xs), min(ys), max(xs), max(ys))
    except (TypeError, ValueError, IndexError):
        return None
