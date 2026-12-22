import json
from copy import deepcopy
from pathlib import Path

import pymupdf
import pytest
from pydantic import ValidationError

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.document import DocumentRef
from agent_studio.core.exceptions import (
    InvalidToolError,
    StorageError,
    ToolInputError,
    WorkflowSpecError,
)
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.base import ToolContext
from agent_studio.tools.document.pdf_extraction import rich_tool
from agent_studio.tools.document.pdf_extraction.rich_projection import (
    RichPdfProjection,
    RichPdfProjectionTool,
    project_rich_pdf,
)
from agent_studio.tools.document.pdf_extraction.rich_schemas import (
    RichPdfExtractOutput,
    iter_images,
)
from agent_studio.tools.document.pdf_extraction.rich_tool import RichPdfExtractTool
from agent_studio.tools.document.pdf_extraction.standalone.document import Table
from agent_studio.tools.document.pdf_extraction.standalone.extraction import extract as core
from tests.tools.document.pdf_extraction.compatibility_support import (
    PDF_FIXTURES,
    PI_WORKFLOW,
    PROJECTION_WORKFLOW,
    candidate_registry,
    write_compatibility_pdf,
)


@pytest.fixture
def compatibility_pdf(tmp_path):
    path = tmp_path / "features.pdf"
    write_compatibility_pdf(path)
    return path


def _inputs(path: Path) -> dict:
    return {"file": {"document_id": path.stem, "object_key": path.name}}


async def _projection(path: Path) -> dict:
    return await run_workflow(
        load_workflow(PROJECTION_WORKFLOW),
        candidate_registry(),
        _inputs(path),
        ToolContext("projection-test", storage=LocalStorage(path.parent)),
    )


def test_candidates_are_rejected_by_production_registry():
    registry = build_registry()
    for tool in (RichPdfExtractTool(), RichPdfProjectionTool()):
        with pytest.raises(InvalidToolError, match="not enabled"):
            registry.register(tool)
    assert candidate_registry().production_keys() == []


async def test_projection_is_loss_aware_deterministic_and_reuses_checkpoints(
    compatibility_pdf, monkeypatch
):
    created = []
    extraction = rich_tool.extract_document

    def tracked(*args, **kwargs):
        created.append(kwargs["pdf_bytes"])
        return extraction(*args, **kwargs)

    monkeypatch.setattr(rich_tool, "extract_document", tracked)
    checkpoints = {}

    async def save(step, output):
        checkpoints[step] = output

    path = compatibility_pdf
    spec = load_workflow(PROJECTION_WORKFLOW)
    registry = candidate_registry()
    context = ToolContext("projection-test", storage=LocalStorage(path.parent))
    fresh = await run_workflow(spec, registry, _inputs(path), context, save_checkpoint=save)
    assert created == [path.read_bytes()]
    assert fresh["rich"] == checkpoints["extract"]
    raw = RichPdfExtractOutput.model_validate(fresh["rich"])
    before = raw.model_dump(mode="json")
    projection = project_rich_pdf(raw)
    assert fresh["normalized"] == projection.model_dump(mode="json")
    assert raw.model_dump(mode="json") == before
    assert raw.model_dump(mode="json") == checkpoints["extract"]
    assert projection.layout.columns_by_block == {}
    assert projection.document.warnings == raw.warnings
    assert {warning.code for warning in projection.document.warnings} >= {
        "no_native_text",
        "image_only_no_native_text",
    }
    for item in raw.extraction.items:
        block_id = f"p{item.page}_r{item.line_number}"
        assert projection.source_items[block_id].kind == item.kind
        block = projection.document.block(block_id)
        assert block.bbox == (item.bbox.to_tuple() if item.bbox else None)
    order = projection.document.reading_order
    icon = next(i for i, key in enumerate(order) if key == "p1_r6")
    assert order[icon - 1 : icon + 2] == ["p1_r5", "p1_r6", "p1_r7"]
    assert projection.document.block(order[icon]).text == ""
    fragments = (
        projection.document.block(order[icon - 1]).text
        + projection.document.block(order[icon + 1]).text
    )
    assert fragments == "6.2 Switch [icon] remains visible."

    # Resume after extraction alone and after both steps. Neither path reopens the PDF.
    for saved in ({"extract": checkpoints["extract"]}, checkpoints):
        restored = await run_workflow(spec, registry, _inputs(path), context, checkpoints=saved)
        assert restored == fresh
    assert len(created) == 1
    tampered = deepcopy(checkpoints)
    tampered["project"]["source_items"]["p1_r1"]["item_number"] = 7
    with pytest.raises(WorkflowSpecError, match="invalid output"):
        await run_workflow(spec, registry, _inputs(path), context, checkpoints=tampered)
    assert len(created) == 1


async def test_projection_places_vertical_merged_cell_once(compatibility_pdf):
    result = await _projection(compatibility_pdf)
    table = next(
        item["content"] for item in result["rich"]["extraction"]["items"] if item["page"] == 9
    )
    vertical = next(cell for cell in table["cells"] if cell["text"] == "Shared vertical")
    assert (vertical["row"], vertical["column"], vertical["rowspan"], vertical["colspan"]) == (
        1,
        0,
        2,
        1,
    )
    assert vertical["bbox"] is not None
    assert result["normalized"]["document"]["pages"][8]["blocks"][0]["table_rows"] == [
        ["Group", "Condition"],
        ["Shared vertical", "First condition"],
        ["", "Second condition"],
        ["Separate row", "Last condition"],
    ]


@pytest.fixture
async def rotated_projection(compatibility_pdf):
    result = await _projection(compatibility_pdf)
    graphic = next(
        item
        for item in result["rich"]["extraction"]["items"]
        if item["page"] == 10 and item["kind"] == "image"
    )
    return result, graphic, compatibility_pdf.parent / graphic["content"]["path"]


def test_rotated_page_projection_keeps_source_geometry_and_asset_link(rotated_projection):
    result, graphic, artifact_path = rotated_projection
    assert result["rich"]["pages"][9]["rotation"] == 90
    projection = RichPdfProjection.model_validate(result["normalized"])
    block = projection.document.block("p10_r2")
    assert block.bbox == tuple(graphic["bbox"].values())
    assert projection.source_items["p10_r2"].kind == "image"
    assert (projection.document.pages[9].width, projection.document.pages[9].height) == (500, 320)
    assert artifact_path.is_file()


def test_rotated_raster_should_contain_graphic_pixels(rotated_projection):
    _, _, artifact_path = rotated_projection
    png = pymupdf.Pixmap(artifact_path.as_posix())
    assert (png.width, png.height) == (120, 160)
    assert min(png.samples) < 100


async def test_projection_retains_partial_extraction_warnings(compatibility_pdf, monkeypatch):
    def fail_table_stage(*args, **kwargs):
        raise RuntimeError("synthetic table failure")

    monkeypatch.setattr(core, "extract_page_tables", fail_table_stage)
    output = await _projection(compatibility_pdf)
    assert output["rich"]["warnings"] == output["normalized"]["document"]["warnings"]
    assert any(
        warning["code"] == "recoverable_extraction_error" and warning["page_number"] == 9
        for warning in output["normalized"]["document"]["warnings"]
    )
    assert any(block["text"] for block in output["normalized"]["document"]["pages"][0]["blocks"])


async def test_invalid_references_and_missing_assets(compatibility_pdf):
    output = await _projection(compatibility_pdf)
    rich = output["rich"]
    bad = deepcopy(rich)
    bad["assets"][0]["object_key"] = "../outside.png"
    with pytest.raises(ValidationError, match="relative storage key"):
        RichPdfExtractOutput.model_validate(bad)
    bad = deepcopy(rich)
    bad["assets"].pop()
    with pytest.raises(ValidationError, match="stored artifact manifest"):
        RichPdfExtractOutput.model_validate(bad)
    source = RichPdfExtractOutput.model_validate(rich)
    image = next(iter_images(source.extraction))
    storage = LocalStorage(compatibility_pdf.parent / "different-scope")
    # Structural references survive normalization. Byte availability is checked separately
    # with an isolated storage read until there is an authorized artifact retrieval contract.
    assert project_rich_pdf(source).source_items
    with pytest.raises(StorageError, match="Document not found"):
        await storage.read_document(
            DocumentRef(document_id="artifact-probe", object_key=image.path)
        )


async def test_missing_line_geometry_is_reported_instead_of_fabricated(compatibility_pdf):
    output = await _projection(compatibility_pdf)
    rich = RichPdfExtractOutput.model_validate(output["rich"])
    line = rich.extraction.items[0].content.lines[0]
    line.spans.clear()
    projected = project_rich_pdf(rich)
    assert projected.document.block("p1_r1").text == line.text
    assert "p1_r1" not in projected.layout.lines_by_block
    assert any(
        loss.code == "text_layout_missing" and "p1_r1" in loss.block_ids
        for loss in projected.limitations
    )
    table = next(item.content for item in rich.extraction.items if isinstance(item.content, Table))
    table.cells[0].colspan = table.column_count + 1
    with pytest.raises(ToolInputError, match="outside its declared grid"):
        project_rich_pdf(rich)


@pytest.mark.parametrize("sample", ["single", "multicolumn"])
async def test_existing_pi_tool_on_candidate_workflow(tmp_path, sample, monkeypatch):
    multicolumn = sample == "multicolumn"
    filename = "pi_extraction_multicolumn.pdf" if multicolumn else "pi_extraction.pdf"
    original = PDF_FIXTURES / filename
    path = tmp_path / filename
    path.write_bytes(original.read_bytes())
    fixture = PDF_FIXTURES / ("pi_multicolumn_pdf_job.json" if multicolumn else "pi_pdf_job.json")
    evidence = json.loads(fixture.read_bytes())
    taxonomy = (
        evidence["taxonomy"]
        if multicolumn
        else json.loads((PDF_FIXTURES / "section_extraction.json").read_bytes())["taxonomy"]
    )
    extracted = []
    original_extract = rich_tool.extract_document

    def count(*args, **kwargs):
        extracted.append(True)
        return original_extract(*args, **kwargs)

    monkeypatch.setattr(rich_tool, "extract_document", count)
    result = await run_workflow(
        load_workflow(PI_WORKFLOW),
        candidate_registry(include_pi=True),
        {**_inputs(path), "taxonomy": taxonomy},
        ToolContext("pi-candidate", storage=LocalStorage(tmp_path)),
    )
    assert len(extracted) == 1
    sections = result["sections"]["sections"]
    assert [section["taxonomy_code"] for section in sections] == evidence["required_section_codes"]
    sources = result["normalized"]["source_items"]
    assert all(source in sources for section in sections for source in section["source_block_ids"])
    content = [section["content"] for section in sections]
    baseline = [section["content"] for section in evidence["expected"]["sections"]]
    if multicolumn:
        assert content != baseline
        assert sections[1]["review_required"]
        assert "Right column continues section 4.1." in content[0]
        assert result["normalized"]["layout"]["columns_by_block"] == {}
    else:
        assert content == baseline
        assert not any(section["review_required"] for section in sections)
