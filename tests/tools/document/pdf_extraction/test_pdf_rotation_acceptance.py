"""Pixel-level checks for the standalone Reader's display-coordinate boundary."""

from pathlib import Path

import pymupdf
import pytest

from agent_studio.tools.document.pdf_extraction.standalone.document import BBox, ImageRef
from agent_studio.tools.document.pdf_extraction.standalone.extraction.extract import (
    extract_document,
)
from tests.tools.document.pdf_extraction.rich_pdf_fixture import _chart

RED = (226, 24, 45)
GREEN = (18, 162, 72)
BLUE = (37, 68, 216)
YELLOW = (235, 189, 39)


def _quadrant_png() -> bytes:
    image = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 94, 60), False)
    for rect, color in (
        ((0, 0, 47, 30), RED),
        ((47, 0, 94, 30), GREEN),
        ((0, 30, 47, 60), BLUE),
        ((47, 30, 94, 60), YELLOW),
    ):
        image.set_rect(pymupdf.IRect(rect), color)
    return image.tobytes("png")


@pytest.mark.parametrize(
    ("rotation", "size", "colors"),
    [
        (0, (148, 120), (RED, GREEN, BLUE, YELLOW)),
        (90, (120, 148), (BLUE, RED, YELLOW, GREEN)),
        (180, (148, 120), (YELLOW, BLUE, GREEN, RED)),
        (270, (120, 148), (GREEN, YELLOW, RED, BLUE)),
    ],
)
def test_rotated_clipped_image_preserves_source_bbox_and_pixel_orientation(
    tmp_path, rotation, size, colors
):
    source = tmp_path / "quadrants.pdf"
    with pymupdf.open() as document:
        page = document.new_page(width=350, height=300)
        page.set_cropbox(pymupdf.Rect(30, 40, 310, 260))
        # The unrotated view is 280 × 220; the right 20 points are outside it.
        page.insert_image((206, 82, 300, 142), stream=_quadrant_png(), keep_proportion=False)
        page.set_rotation(rotation)
        document.save(source)

    result = extract_document(str(source), tmp_path / "images")
    [image] = [item.content for item in result.items if isinstance(item.content, ImageRef)]
    assert image.bbox == BBox(206, 82, 300, 142)
    pixmap = pymupdf.Pixmap(image.path)
    assert (image.width, image.height) == (pixmap.width, pixmap.height) == size
    assert (
        tuple(
            pixmap.pixel(int(pixmap.width * x), int(pixmap.height * y))
            for x, y in ((0.25, 0.25), (0.75, 0.25), (0.25, 0.75), (0.75, 0.75))
        )
        == colors
    )


def test_rotated_infographic_keeps_chart_pixels_and_uses_one_transform(tmp_path):
    path = tmp_path / "chart.pdf"
    with pymupdf.open() as document:
        page = document.new_page(width=950, height=520)
        _chart(page)
        page.set_rotation(270)
        document.save(path)

    result = extract_document(str(path), tmp_path / "images")
    [chart] = [item.content for item in result.items if isinstance(item.content, ImageRef)]
    assert {"First panel", "Second panel", "Chart notes"} <= set(chart.labels)
    with pymupdf.open(path) as document:
        page = document[0]
        clip = (pymupdf.Rect(chart.bbox.to_tuple()) * page.rotation_matrix) & page.rect
        point = pymupdf.Point(550, 252) * page.rotation_matrix
    pixmap = pymupdf.Pixmap(Path(chart.path).as_posix())
    actual = pixmap.pixel(round((point.x - clip.x0) * 2), round((point.y - clip.y0) * 2))
    assert (pixmap.width, pixmap.height) == (chart.width, chart.height)
    assert all(abs(a - b) <= 2 for a, b in zip(actual, (51, 128, 204), strict=True))


def test_repeated_xref_is_rasterized_for_each_page_orientation(tmp_path):
    path = tmp_path / "reused.pdf"
    with pymupdf.open() as document:
        page = document.new_page(width=340, height=280)
        xref = page.insert_image((67, 100, 161, 160), stream=_quadrant_png(), keep_proportion=False)
        page = document.new_page(width=340, height=280)
        page.insert_image((67, 100, 161, 160), xref=xref, keep_proportion=False)
        page.set_rotation(90)
        document.save(path)
    result = extract_document(str(path), tmp_path / "images")
    first, second = [item.content for item in result.items if isinstance(item.content, ImageRef)]
    assert first.xref == second.xref
    assert (first.width, first.height) == (188, 120)
    assert (second.width, second.height) == (120, 188)
    assert pymupdf.Pixmap(first.path).pixel(20, 20) == RED
    assert pymupdf.Pixmap(second.path).pixel(20, 20) == BLUE
