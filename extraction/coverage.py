"""Compare raw extraction with the PDF's text layer and raster placements."""

from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
import re
from unicodedata import normalize

import pymupdf

from ..document import BBox, DocumentContent, ImageRef, Table, TextBlock


@dataclass(frozen=True)
class PageCoverage:
    page: int
    source_words: int
    missing_words: Counter[str]
    source_images: int
    unmatched_images: int
    tables: int

    @property
    def status(self) -> str:
        if self.missing_words or self.unmatched_images or not self.source_words:
            return "Review"
        return "Checked"


def _words(text: str) -> list[str]:
    return re.findall(r"[^\W_]+", normalize("NFKC", text).replace("\u00ad", ""))


def check_coverage(pdf_path: str | Path, content: DocumentContent) -> list[PageCoverage]:
    """Flag word-count differences and source images without a saved placement."""
    by_page = defaultdict(list)
    for item in content.items:
        by_page[item.page].append(item.content)

    pages = []
    with pymupdf.open(pdf_path) as document:
        for number, page in enumerate(document, start=1):
            extracted_words: Counter[str] = Counter()
            images: list[ImageRef] = []
            tables = 0
            for payload in by_page[number]:
                if isinstance(payload, TextBlock):
                    extracted_words.update(_words(payload.text))
                elif isinstance(payload, Table):
                    tables += 1
                    for cell in payload.cells:
                        extracted_words.update(_words(cell.text))
                        images.extend(cell.images)
                elif isinstance(payload, ImageRef):
                    images.append(payload)

            saved_boxes = []
            for image in images:
                if Path(image.path).is_file():
                    saved_boxes.append(image.bbox)
                    for label in image.labels:
                        extracted_words.update(_words(label))

            source_words = Counter(_words(page.get_text()))
            source_boxes = [BBox(*image["bbox"]) for image in page.get_image_info()]
            source_boxes = [box for box in source_boxes if not box.is_empty]
            unmatched_images = sum(
                not any(box.overlap_ratio(saved) >= 0.9 for saved in saved_boxes)
                for box in source_boxes
            )
            pages.append(PageCoverage(
                page=number,
                source_words=source_words.total(),
                missing_words=source_words - extracted_words,
                source_images=len(source_boxes),
                unmatched_images=unmatched_images,
                tables=tables,
            ))
    return pages
