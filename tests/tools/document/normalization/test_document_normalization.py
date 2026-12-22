import json
from pathlib import Path

import pytest

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.bootstrap import build_registry
from agent_studio.core.exceptions import ToolInputError
from agent_studio.runtime.executor import execute_tool
from agent_studio.tools.base import ToolContext

FIXTURES = Path(__file__).resolve().parents[3] / "fixtures"


@pytest.fixture
def extracted_pi():
    sample = json.loads((FIXTURES / "section_extraction.json").read_text(encoding="utf-8"))
    document = sample["document"]
    del document["reading_order"]
    return document


async def normalize(document):
    return await execute_tool(
        build_registry(),
        "document.normalize",
        "1.0.0",
        {"document": document},
        ToolContext("test-normalization"),
    )


async def test_two_document_tools_preserve_pdf_fixture_order_and_block_ids():
    extracted = await execute_tool(
        build_registry(),
        "pdf.extract",
        "1.0.0",
        {"document": {"document_id": "fixture", "object_key": "harvest_promotional.pdf"}},
        ToolContext("test-extraction", storage=LocalStorage(FIXTURES)),
    )

    normalized = await normalize(extracted.model_dump())

    assert normalized == await normalize(extracted.model_dump())
    assert normalized.reading_order == ["p1_b1", "p2_b1"]
    assert normalized.model_dump(exclude={"reading_order"}) == extracted.model_dump()


async def test_normalization_orders_pages_and_retains_raw_blocks_for_traceability(extracted_pi):
    first, second = extracted_pi["pages"]
    header, heading, body, fragment = first["blocks"]
    footer, table, safety, continuation = second["blocks"]
    header["type"] = "header"
    fragment["text"] = " \n"
    continuation["text"] = body["text"]
    extracted_pi["pages"].reverse()

    normalized = await normalize(extracted_pi)

    assert [page.page_number for page in normalized.pages] == [1, 2]
    assert normalized.reading_order == [
        block["block_id"] for block in (heading, body, table, safety, continuation)
    ]
    for block in (header, footer, fragment):
        assert normalized.block(block["block_id"]).text == block["text"]
    assert normalized.block(table["block_id"]).table_rows == table["table_rows"]
    assert [warning.model_dump() for warning in normalized.warnings] == extracted_pi["warnings"]


async def test_normalization_rejects_duplicate_page_numbers(extracted_pi):
    first, second = extracted_pi["pages"]
    second["page_number"] = first["page_number"]
    for block in second["blocks"]:
        block["page_number"] = second["page_number"]

    with pytest.raises(ToolInputError, match="Normalization requires unique page numbers"):
        await normalize(extracted_pi)
