import importlib
import json
import os
import sys
from hashlib import sha256
from pathlib import Path
from types import ModuleType

import pymupdf
import pytest

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.bootstrap import build_registry
from agent_studio.core.exceptions import (
    InvalidToolError,
    StorageError,
    ToolInputError,
    WorkflowSpecError,
)
from agent_studio.runtime.executor import execute_tool
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.base import ToolContext
from agent_studio.tools.document.pdf_extraction import rich_tool
from agent_studio.tools.document.pdf_extraction.rich_schemas import RichPdfExtractOutput
from agent_studio.tools.document.pdf_extraction.rich_tool import RichPdfExtractTool
from agent_studio.tools.document.pdf_extraction.standalone.extraction import extract as core
from tests.tools.document.pdf_extraction.rich_pdf_fixture import write_rich_pdf_fixture

ROOT = Path(__file__).resolve().parents[4]
WORKFLOW = ROOT / "workflows/examples/rich_pdf_candidate.yaml"
MULTICOLUMN = ROOT / "tests/fixtures/pi_extraction_multicolumn.pdf"


@pytest.fixture
def rich_fixture(tmp_path):
    path = tmp_path / "rich.pdf"
    write_rich_pdf_fixture(path)
    return path


def _registry() -> ToolRegistry:
    registry = ToolRegistry()
    registry.register(RichPdfExtractTool())
    return registry


async def _execute(path: Path, root: Path | None = None) -> dict:
    storage_root = root or path.parent
    return await run_workflow(
        load_workflow(WORKFLOW),
        _registry(),
        {
            "file": {
                "document_id": path.stem,
                "object_key": path.relative_to(storage_root).as_posix(),
            }
        },
        ToolContext("rich-test", storage=LocalStorage(storage_root)),
    )


def test_candidate_is_available_only_in_an_isolated_registry():
    production = build_registry()
    with pytest.raises(InvalidToolError, match="not enabled"):
        production.register(RichPdfExtractTool())
    assert not production.has("pdf_extract", "3.0.0")
    assert production.has("pdf.extract", "1.0.0")
    assert production.has("pdf.extract", "2.0.0")
    isolated = _registry()
    assert isolated.describe_one("pdf_extract", "3.0.0")["production_ready"] is False
    assert isolated.production_keys() == []


async def test_workflow_preserves_rich_pdf_and_checkpoint(rich_fixture, monkeypatch):
    path = rich_fixture
    spec = load_workflow(WORKFLOW)
    registry = _registry()
    context = ToolContext("rich-test", storage=LocalStorage(path.parent))
    source_hash = sha256(path.read_bytes()).hexdigest()
    inputs = {
        "file": {
            "document_id": path.stem,
            "object_key": path.name,
            "sha256": source_hash,
            "version_id": "synthetic-v1",
        }
    }
    checkpoints = {}
    scratch_paths: list[Path] = []
    temporary_directory = rich_tool.TemporaryDirectory

    def observe_scratch(*args, **kwargs):
        scratch = temporary_directory(*args, **kwargs)
        scratch_paths.append(Path(scratch.name))
        return scratch

    monkeypatch.setattr(rich_tool, "TemporaryDirectory", observe_scratch)

    async def save(step, output):
        checkpoints[step] = output

    output = await run_workflow(spec, registry, inputs, context, save_checkpoint=save)
    validated = RichPdfExtractOutput.model_validate(output)
    assert validated.source_sha256 == source_hash
    assert validated.source_version_id == "synthetic-v1"
    assert scratch_paths and all(not scratch.exists() for scratch in scratch_paths)
    assert [page.page_number for page in validated.pages] == list(range(1, 9))
    assert validated.pages[6].rotation == 90
    assert validated.pages[6].visible_box.width == 540

    items = output["extraction"]["items"]
    text = [item for item in items if item["kind"] == "text"]
    spans = [span for item in text for line in item["content"]["lines"] for span in line["spans"]]
    assert any(span["bold"] and "Bold sample" in span["text"] for span in spans)
    assert any(span["italic"] and "Italic sample" in span["text"] for span in spans)
    assert any(span["underline"] and "Underlined sample" in span["text"] for span in spans)
    assert "Native text and styled spans" in "\n".join(item["content"]["text"] for item in text)

    tables = {item["page"]: item["content"] for item in items if item["kind"] == "table"}
    assert any(cell["colspan"] > 1 and cell["bbox"] for cell in tables[2]["cells"])
    assert any(cell["images"] and cell["parts"] for cell in tables[2]["cells"])
    assert any(cell["text"] == "HMI:" for cell in tables[3]["cells"])
    assert any(cell["text"] == "Data ownership:" for cell in tables[8]["cells"])
    charts = [item["content"] for item in items if item["kind"] == "image" and item["page"] == 4]
    assert any(
        {"First panel", "Second panel", "Chart notes"} <= set(chart["labels"]) for chart in charts
    )
    inline = next(
        index
        for index, item in enumerate(items)
        if item["kind"] == "image" and item["page"] == 1 and item["bbox"]["x0"] == 105
    )
    assert items[inline - 1]["kind"] == items[inline + 1]["kind"] == "text"
    before_icon = items[inline - 1]["content"]["text"]
    after_icon = items[inline + 1]["content"]["text"]
    assert before_icon + after_icon == "6.2 Switch [icon] remains visible."
    assert {(item["page_number"], item["code"]) for item in output["warnings"]} >= {
        (5, "no_native_text"),
        (6, "image_only_no_native_text"),
    }

    for artifact in validated.assets:
        image = (path.parent / artifact.object_key).read_bytes()
        assert image.startswith(b"\x89PNG\r\n\x1a\n")
        assert sha256(image).hexdigest() == artifact.sha256
        assert len(image) == artifact.size_bytes

    async def unexpected_run(*args):
        pytest.fail("Checkpoint restoration reran PDF extraction")

    monkeypatch.setattr(RichPdfExtractTool, "run", unexpected_run)
    assert await run_workflow(spec, registry, inputs, context, checkpoints=checkpoints) == output

    tampered = json.loads(json.dumps(checkpoints))
    tampered["extract"]["extraction"]["items"][0]["content"]["text"] = "Incorrect text"
    with pytest.raises(WorkflowSpecError, match="invalid output"):
        await run_workflow(spec, registry, inputs, context, checkpoints=tampered)

    checkpoints["extract"]["assets"].pop()
    with pytest.raises(WorkflowSpecError, match="invalid output"):
        await run_workflow(spec, registry, inputs, context, checkpoints=checkpoints)


@pytest.fixture
def original_reader(monkeypatch):
    configured = os.getenv("AGENT_STUDIO_STANDALONE_PDF_REFERENCE")
    if not configured:
        pytest.skip("Requires an isolated export of the pinned standalone PDF source")
    path = Path(configured)
    monkeypatch.syspath_prepend(str(path.parent))
    # Import the byte-identical extraction code without loading the app/LLM re-export in __init__.
    package = ModuleType(f"{path.name}.extraction")
    package.__path__ = [str(path / "extraction")]
    monkeypatch.setitem(sys.modules, package.__name__, package)
    return importlib.import_module(f"{path.name}.extraction.extract").extract_document


def _replace_image_keys(value, lookup):
    if isinstance(value, list):
        return [_replace_image_keys(item, lookup) for item in value]
    if isinstance(value, dict):
        result = {key: _replace_image_keys(item, lookup) for key, item in value.items()}
        if "path" in result and "xref" in result:
            result["path"] = lookup(result["path"])
        return result
    return value


@pytest.mark.parametrize("sample", ["rich", "multicolumn"])
async def test_full_structured_output_matches_original_reader(
    original_reader, rich_fixture, sample, tmp_path
):
    if sample == "rich":
        path = rich_fixture
    else:
        path = tmp_path / MULTICOLUMN.name
        path.write_bytes(MULTICOLUMN.read_bytes())
    original = original_reader(str(path), tmp_path / "original-assets").to_dict()
    original["name"] = path.stem
    output = await _execute(path)
    keys = {asset["object_key"]: asset["sha256"] for asset in output["assets"]}
    original = _replace_image_keys(original, lambda key: sha256(Path(key).read_bytes()).hexdigest())
    integrated = _replace_image_keys(output["extraction"], keys.__getitem__)
    assert integrated == original
    if sample == "multicolumn":
        items = integrated["items"]
        assert any(0 < item["bbox"]["x0"] < 200 for item in items)
        assert any(item["bbox"]["x0"] > 250 for item in items)
    assert json.loads(json.dumps(output)) == output


@pytest.mark.parametrize("kind", ["empty", "invalid", "encrypted"])
async def test_unreadable_pdf_fails_with_canonical_input_error(tmp_path, kind):
    path = tmp_path / "unreadable.pdf"
    if kind == "encrypted":
        with pymupdf.open() as pdf:
            pdf.new_page().insert_text((72, 72), "Synthetic protected PDF")
            pdf.save(
                path, encryption=pymupdf.PDF_ENCRYPT_AES_256, owner_pw="test", user_pw="reader"
            )
    else:
        path.write_bytes(b"" if kind == "empty" else b"not a PDF")
    with pytest.raises(ToolInputError) as exc:
        await execute_tool(
            _registry(),
            "pdf_extract",
            "3.0.0",
            {"document": {"document_id": "test", "object_key": path.name}},
            ToolContext("rich-test", storage=LocalStorage(tmp_path)),
        )
    assert exc.value.code == "INVALID_PDF"
    assert not (tmp_path / "artifacts").exists()


async def test_full_document_ref_bound_to_source_checksum(rich_fixture):
    with pytest.raises(StorageError, match="SHA-256"):
        await execute_tool(
            _registry(),
            "pdf_extract",
            "3.0.0",
            {
                "document": {
                    "document_id": "test",
                    "object_key": rich_fixture.name,
                    "sha256": "0" * 64,
                }
            },
            ToolContext("rich-test", storage=LocalStorage(rich_fixture.parent)),
        )


async def test_recoverable_stage_failure_is_returned_without_exception_text(
    rich_fixture, monkeypatch
):
    def failing_tables(*args, **kwargs):
        raise RuntimeError("restricted stage internals")

    monkeypatch.setattr(core, "extract_page_tables", failing_tables)
    output = await _execute(rich_fixture)
    warnings = [w for w in output["warnings"] if w["code"] == "recoverable_extraction_error"]
    assert any("Page 2 of 8 tables" in w["message"] and w["page_number"] == 2 for w in warnings)
    assert all("restricted stage internals" not in w["message"] for w in warnings)
    assert any(item["kind"] == "text" for item in output["extraction"]["items"])
