import json
from copy import deepcopy
from pathlib import Path

import pymupdf
import pytest

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.bootstrap import build_registry
from agent_studio.core.exceptions import InvalidToolError, WorkflowSpecError
from agent_studio.runtime.executor import execute_tool
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.base import ToolContext
from agent_studio.tools.document.pdf_extraction import reader, rich_tool
from agent_studio.tools.document.pdf_extraction.pi_compatible import (
    PiLayoutProjectionTool,
    RichPdfPiCaptureTool,
)
from agent_studio.tools.document.pdf_extraction.standalone.extraction import extract as core
from tests.tools.document.pdf_extraction.acceptance_support import (
    PDF_FIXTURES,
    WORKFLOW,
    acceptance_registry,
)


@pytest.mark.parametrize(
    ("fixture_name", "pdf_name"),
    [
        ("pi_pdf_job.json", "pi_extraction.pdf"),
        ("pi_multicolumn_pdf_job.json", "pi_extraction_multicolumn.pdf"),
    ],
)
async def test_candidate_matches_published_pi_and_restores_without_extraction(
    fixture_name, pdf_name, monkeypatch
):
    fixture = json.loads((PDF_FIXTURES / fixture_name).read_bytes())
    expected = fixture["expected"]
    taxonomy = fixture.get("taxonomy")
    if taxonomy is None:
        taxonomy = json.loads((PDF_FIXTURES / "section_extraction.json").read_bytes())["taxonomy"]
    inputs = {
        "file": {"document_id": fixture["document"]["document_id"], "object_key": pdf_name},
        "taxonomy": taxonomy,
        "required_section_codes": fixture["required_section_codes"],
    }
    spec = load_workflow(WORKFLOW)
    registry = acceptance_registry()
    context = ToolContext("pi-acceptance", storage=LocalStorage(PDF_FIXTURES))
    checkpoints = {}

    async def save(step, value):
        checkpoints[step] = value

    counts = {"reader": 0, "pages": 0, "native_tables": 0, "pi_text": 0, "rich_text": 0}

    def track(module, attr, key):
        original = getattr(module, attr)

        def run(*args, **kwargs):
            counts[key] += 1
            return original(*args, **kwargs)

        monkeypatch.setattr(module, attr, run)

    track(rich_tool, "extract_document", "reader")
    track(core, "_extract_one_page", "pages")
    track(pymupdf.Page, "find_tables", "native_tables")
    track(reader, "_text_items", "pi_text")
    track(core, "extract_text_blocks", "rich_text")
    result = await run_workflow(spec, registry, inputs, context, save_checkpoint=save)
    assert counts == {"reader": 1, "pages": 2, "native_tables": 2, "pi_text": 2, "rich_text": 2}
    assert result["rich"] == checkpoints["extract"]["rich"]
    projection = result["projection"]
    assert projection["document"]["reading_order"] == expected["reading_order"]
    assert projection["layout"]["columns_by_block"] == expected.get("columns_by_block", {})
    sections = result["sections"]["sections"]
    assert result["sections"]["unassigned_block_ids"] == expected["unassigned_block_ids"]
    assert [
        {
            key: section[key]
            for key in ("taxonomy_code", "page_start", "page_end", "source_block_ids", "content")
        }
        for section in sections
    ] == expected["sections"]
    assert not any(section["review_required"] for section in sections)
    assert result["validation"]["passed"] and result["coverage"]["passed"]
    assert result["coverage"]["covered_codes"] == fixture["required_section_codes"]

    table_rows = {
        block["block_id"]: block["table_rows"]
        for page in projection["document"]["pages"]
        for block in page["blocks"]
        if block["type"] == "table"
    }
    if "tables" in expected:
        assert table_rows == expected["tables"]
        for key in expected["tables"]:
            assert len(projection["source_items"][key]["overlapping_rich_items"]) > 1
        # The standalone block joins left-column text and a right-column cell.
        # Both native blocks retain the link to that one original item.
        joined = {"page_number": 1, "item_number": 7, "kind": "text"}
        assert joined in projection["source_items"]["p1_b5"]["overlapping_rich_items"]
        assert joined in projection["source_items"]["p1_b6"]["overlapping_rich_items"]
    assert all(
        projection["source_items"][block_id]["overlapping_rich_items"]
        for section in sections
        for block_id in section["source_block_ids"]
    )
    assert all(value["overlapping_rich_items"] for value in projection["source_items"].values())

    for partial in ({"extract": checkpoints["extract"]}, checkpoints):
        restored = await run_workflow(spec, registry, inputs, context, checkpoints=partial)
        assert restored == result
    tampered = deepcopy(checkpoints)
    tampered["project"]["source_items"][expected["reading_order"][0]]["source_box"][0] += 1
    with pytest.raises(WorkflowSpecError, match="invalid output"):
        await run_workflow(spec, registry, inputs, context, checkpoints=tampered)
    assert counts["reader"] == 1 and counts["pages"] == 2


def _spanning_document(path: Path) -> None:
    with pymupdf.open() as doc:
        page = doc.new_page(width=600, height=430)
        page.insert_text(
            (75, 53), "A full-width heading extends across the middle of the document."
        )
        for number, y in enumerate((91, 126, 270, 303), start=1):
            page.insert_text((80, y), f"Left evidence {number}")
            page.insert_text((345, y), f"Right evidence {number}")
        for y in (156, 181, 206, 231):
            page.draw_line((75, y), (530, y))
        for x in (75, 300, 530):
            page.draw_line((x, 156), (x, 231))
        for n, y in enumerate((174, 199, 223), start=1):
            page.insert_text((84, y), f"Marker {n}")
            page.insert_text((316, y), f"Value {n}")
        doc.save(path)


async def test_spanning_regions_and_inline_provenance(tmp_path):
    from tests.tools.document.pdf_extraction.compatibility_support import write_compatibility_pdf

    _spanning_document(tmp_path / "spanning.pdf")
    write_compatibility_pdf(tmp_path / "inline.pdf")
    registry = acceptance_registry()
    ctx = ToolContext("acceptance-test", storage=LocalStorage(tmp_path))

    async def project(name):
        captured = await execute_tool(
            registry,
            "pdf_extract",
            "3.1.0",
            {
                "document": {"document_id": name, "object_key": name},
            },
            ctx,
        )
        return await execute_tool(
            registry, "rich_pdf_project_pi", "0.1.0", captured.model_dump(mode="json"), ctx
        )

    spanning = await project("spanning.pdf")
    blocks = spanning.document.pages[0].blocks
    assert [block.text for block in blocks if block.text] == [
        "A full-width heading extends across the middle of the document.",
        "Left evidence 1",
        "Left evidence 2",
        "Right evidence 1",
        "Right evidence 2",
        "Left evidence 3",
        "Left evidence 4",
        "Right evidence 3",
        "Right evidence 4",
    ]
    table = next(block for block in blocks if block.table_rows)
    assert blocks.index(table) == 5
    assert table.block_id not in spanning.layout.columns_by_block
    assert blocks[0].block_id not in spanning.layout.columns_by_block
    for block in blocks:
        if block.text.startswith("Left"):
            assert spanning.layout.columns_by_block[block.block_id] == 1
        if block.text.startswith("Right"):
            assert spanning.layout.columns_by_block[block.block_id] == 2

    inline = await project("inline.pdf")
    [block] = [block for block in inline.document.pages[0].blocks if "Switch [icon]" in block.text]
    assert block.text == "6.2 Switch [icon] remains visible."
    linked = inline.source_items[block.block_id].overlapping_rich_items
    assert [(item.item_number, item.kind) for item in linked] == [
        (5, "text"),
        (6, "image"),
        (7, "text"),
    ]


def test_new_versions_remain_gated():
    production = build_registry()
    for tool in (RichPdfPiCaptureTool(), PiLayoutProjectionTool()):
        with pytest.raises(InvalidToolError, match="not enabled"):
            production.register(tool)
    assert acceptance_registry().production_keys() == []
