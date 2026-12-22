import json
from pathlib import Path

import pymupdf
import pytest

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.document import BlockType
from agent_studio.core.exceptions import ToolInputError
from agent_studio.runtime.executor import execute_tool
from agent_studio.tools.base import ToolContext
from agent_studio.tools.document.pdf_extraction.reader import extract_pdf, extract_pdf_with_layout
from tests.pi_pdf_worker import PI_MULTI_PDF

FIXTURES = Path(__file__).resolve().parents[3] / "fixtures"
PDF_FIXTURE = "harvest_promotional.pdf"


@pytest.fixture
def fixture_quotes():
    sample = json.loads((FIXTURES / "harvest_validation.json").read_text(encoding="utf-8"))
    return [claim["source_quote"] for claim in sample["input"]["claims"]]


async def extract(directory, *, job_id="test-extraction", ocr="auto"):
    return await execute_tool(
        build_registry(),
        "pdf.extract",
        "1.0.0",
        {"document": {"document_id": "fixture", "object_key": PDF_FIXTURE}, "ocr": ocr},
        ToolContext(job_id, storage=LocalStorage(directory)),
    )


async def test_reads_existing_pdf_in_page_order_and_reuses_source_block_ids(fixture_quotes):
    first = await extract(FIXTURES, job_id="first-job")
    second = await extract(FIXTURES, job_id="second-job", ocr="off")

    assert first == second
    assert first.document_id == "fixture" and first.page_count == 2
    assert first.extractor.name == "pymupdf"
    assert first.warnings == []
    assert [page.page_number for page in first.pages] == [1, 2]
    for page, quote in zip(first.pages, fixture_quotes, strict=True):
        (block,) = page.blocks
        assert block.page_number == page.page_number
        assert block.block_id == f"p{page.page_number}_b1"
        assert block.type == BlockType.PARAGRAPH and block.text == quote
        x0, y0, x1, y1 = block.bbox
        assert 0 < x0 < x1 < page.width
        assert 0 < y0 < y1 < page.height


async def test_orders_same_row_left_to_right_and_keeps_table_text_once(tmp_path, fixture_quotes):
    sample = json.loads((FIXTURES / "section_extraction.json").read_text(encoding="utf-8"))
    rows = next(
        block["table_rows"]
        for page in sample["document"]["pages"]
        for block in page["blocks"]
        if block["type"] == "table"
    )
    with pymupdf.open() as document:
        page = document.new_page()
        # Write the right-hand text first, a little higher than its left-hand neighbor.
        page.insert_text((330, 70), fixture_quotes[1])
        page.insert_text((54, 72), fixture_quotes[0])
        for x in (54, 160, 275):
            page.draw_line((x, 125), (x, 195))
        for y in (125, 160, 195):
            page.draw_line((54, y), (275, y))
        for y, row in zip((148, 183), rows, strict=True):
            for x, cell in zip((64, 170), row, strict=True):
                page.insert_text((x, y), cell)
        document.save(tmp_path / PDF_FIXTURE)

    result = await extract(tmp_path)

    left, right, table = result.pages[0].blocks
    assert [left.text, right.text] == fixture_quotes
    assert [left.block_id, right.block_id, table.block_id] == ["p1_b1", "p1_b2", "p1_b3"]
    assert table.type == BlockType.TABLE and table.table_rows == rows


async def test_blank_page_is_retained_with_a_warning(tmp_path):
    with pymupdf.open() as document:
        document.new_page()
        document.save(tmp_path / PDF_FIXTURE)

    result = await extract(tmp_path)

    assert result.page_count == 1 and result.pages[0].blocks == []
    assert [(warning.code, warning.page_number) for warning in result.warnings] == [
        ("pdf_no_text_layer", 1)
    ]


def test_column_reordering_preserves_pdf_block_identity():
    pdf = PI_MULTI_PDF.read_bytes()
    row_order = extract_pdf(pdf, "fixture")
    column_order = extract_pdf_with_layout(pdf, "fixture").document

    before = {block.block_id: block for page in row_order.pages for block in page.blocks}
    after = {block.block_id: block for page in column_order.pages for block in page.blocks}
    assert before == after
    assert list(before) != list(after)


async def test_empty_pdf_and_forced_ocr_report_input_errors(tmp_path):
    (tmp_path / PDF_FIXTURE).touch()
    with pytest.raises(ToolInputError, match="empty or unreadable"):
        await extract(tmp_path)
    with pytest.raises(ToolInputError, match="Forced OCR is unavailable"):
        await extract(FIXTURES, ocr="force")
