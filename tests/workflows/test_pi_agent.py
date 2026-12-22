import json
import os
from copy import deepcopy
from hashlib import sha256
from pathlib import Path

import pymupdf
import pytest
from psycopg import connect

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.application.pi_review import prepare_pi_review
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.shared_worker import SharedEvent
from agent_studio.core.exceptions import WorkflowSpecError
from agent_studio.runtime.workflow_definition import validate_workflow_definition
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.base import ToolContext
from tests.test_shared_postgres_worker import execution as execution
from tests.test_shared_transport import transport as transport
from tests.tools.catalog.test_catalog_integration import publish_fixture_workflow
from tests.tools.document.pdf_extraction.acceptance_support import (
    PDF_FIXTURES,
    acceptance_registry,
)
from tests.tools.document.pdf_extraction.acceptance_support import WORKFLOW as RICH_WORKFLOW
from tests.tools.document.pdf_extraction.test_pdf_rotation_acceptance import _quadrant_png

PI_WORKFLOW = Path(__file__).resolve().parents[2] / "workflows/canonical/pi_extraction_v2.yaml"


def _read_fixture(name: str) -> dict:
    return json.loads((PDF_FIXTURES / name).read_bytes())


def _save(name: str, value: dict) -> None:
    output = os.environ.get("AGENT_STUDIO_PI_AGENT_EVIDENCE")
    if output:
        (Path(output) / name).write_text(
            json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8"
        )


def _inputs(pdf: Path, fixture_name: str = "pi_pdf_job.json") -> dict:
    fixture = _read_fixture(fixture_name)
    return {
        "file": {
            "document_id": fixture["document"]["document_id"],
            "object_key": pdf.name,
            "version_id": "test-revision",
            "sha256": sha256(pdf.read_bytes()).hexdigest(),
        },
        "taxonomy": fixture.get("taxonomy") or _read_fixture("section_extraction.json")["taxonomy"],
        "required_section_codes": fixture["required_section_codes"],
    }


@pytest.mark.parametrize(
    ("case", "fixture_name", "pdf_name"),
    [
        ("single", "pi_pdf_job.json", "pi_extraction.pdf"),
        ("multicolumn", "pi_multicolumn_pdf_job.json", "pi_extraction_multicolumn.pdf"),
    ],
)
async def test_pi_agent_compares_published_v2_and_isolated_rich(case, fixture_name, pdf_name):
    inputs = _inputs(PDF_FIXTURES / pdf_name, fixture_name)
    context = ToolContext(job_id=case, storage=LocalStorage(PDF_FIXTURES))
    registry = build_registry(include_catalog=True)
    checkpoints = {}

    async def collect(step, output):
        checkpoints[step] = output

    result = await run_workflow(
        load_workflow(PI_WORKFLOW), registry, inputs, context, save_checkpoint=collect
    )
    review = await prepare_pi_review(result, registry)
    rich = await run_workflow(load_workflow(RICH_WORKFLOW), acceptance_registry(), inputs, context)
    expected = _read_fixture(fixture_name)["expected"]
    assert rich["validation"]["passed"] and rich["coverage"]["passed"]
    for row, fixture_row in zip(rich["sections"]["sections"], expected["sections"], strict=True):
        assert {key: row[key] for key in fixture_row} == fixture_row
    assert result["sections"] and result["overall_eligibility"] == "pending"
    assert review["coverage"]["processed_pages"] == [1, 2]
    assert review["validation"]["passed"]
    assert review["unassigned_block_ids"] == result["unassigned_block_ids"]
    assert review["taxonomy_matches_policy"]
    assert any(row["table_block_ids"] for row in review["drafts"])
    for draft, section in zip(review["drafts"], result["sections"], strict=True):
        assert draft["reviewed_section_preview"]["content"] == section["content"]
        assert draft["source_block_ids"] == section["source_block_ids"]
    _save(f"{case}-pi-result.json", result)
    _save(f"{case}-pi-review.json", review)
    _save(
        f"{case}-pi-comparison.json",
        {
            "v2_layout": checkpoints["extract"]["layout"],
            "published_expected": expected,
            "rich_sections": rich["sections"],
            "rich_validation": rich["validation"],
            "rich_coverage": rich["coverage"],
            "rich_projection": rich["projection"],
        },
    )


def _named_pdf(path: Path, *, rotation: int) -> None:
    with pymupdf.open() as document:
        page = document.new_page(width=612, height=550)
        page.insert_text((48, 36), "Unattached synthetic cover note", fontsize=10)
        for y, title, marker in (
            (85, "INDICATIONS AND USAGE", "A"),
            (160, "DOSAGE AND ADMINISTRATION", "B"),
            (235, "WARNINGS AND PRECAUTIONS", "C"),
        ):
            page.insert_text((48, y), title, fontsize=12, fontname="hebo")
            page.insert_text(
                (48, y + 30),
                f"Synthetic section body marker {marker}. This text is for workflow tests.",
                fontsize=10,
            )
        if rotation:
            page.insert_image((60, 315, 154, 375), stream=_quadrant_png())
            page.set_rotation(rotation)
        document.save(path)


@pytest.mark.parametrize("rotation", [0, 90])
async def test_named_pi_sections_and_rotated_source_remain_reviewable(tmp_path, rotation):
    pdf = tmp_path / f"named-{rotation}.pdf"
    _named_pdf(pdf, rotation=rotation)
    inputs = _inputs(pdf)
    inputs.update(
        taxonomy={
            "taxonomy_id": "synthetic-named",
            "version": "1.0.0",
            "entries": [
                {"code": "indication", "title": "Indications and usage"},
                {"code": "dosage", "title": "Dosage and administration"},
                {"code": "warning", "title": "Warnings and precautions"},
            ],
        },
        required_section_codes=["indication", "dosage", "warning"],
    )
    context = ToolContext(job_id=f"named-{rotation}", storage=LocalStorage(tmp_path))
    registry = build_registry(include_catalog=True)
    checkpoints = {}

    async def collect(step, output):
        checkpoints[step] = output

    v2 = await run_workflow(
        load_workflow(PI_WORKFLOW), registry, inputs, context, save_checkpoint=collect
    )
    rich = await run_workflow(load_workflow(RICH_WORKFLOW), acceptance_registry(), inputs, context)
    review = await prepare_pi_review(v2, registry)
    assert {section["taxonomy_code"] for section in v2["sections"]} == set(
        inputs["required_section_codes"]
    )
    assert all(section["section_number"] is None for section in v2["sections"])
    assert all(row["reviewed_section_preview"]["section_code"] is None for row in review["drafts"])
    assert v2["unassigned_block_ids"] and rich["sections"]["sections"]
    assert all(section["page_start"] == section["page_end"] == 1 for section in v2["sections"])
    if rotation:
        [asset] = rich["rich"]["assets"]
        image = tmp_path / asset["object_key"]
        assert sha256(image.read_bytes()).hexdigest() == asset["sha256"]
        pixels = pymupdf.Pixmap(image.as_posix())
        assert pixels.height > pixels.width
    _save(f"named-{rotation}-pi-result.json", v2)
    _save(f"named-{rotation}-pi-review.json", review)
    _save(
        f"named-{rotation}-pi-comparison.json",
        {
            "v2_layout": checkpoints["extract"]["layout"],
            "rich_sections": rich["sections"],
            "rich_projection": rich["projection"],
            "rich_assets": rich["rich"]["assets"],
        },
    )


async def test_review_reports_missing_sections_incomplete_pages_and_bad_source_links():
    registry = build_registry(include_catalog=True)
    inputs = _inputs(PDF_FIXTURES / "pi_extraction.pdf")
    inputs["taxonomy"]["entries"].append({"code": "missing", "title": "Absent fixture section"})
    inputs["required_section_codes"].append("missing")
    spec = load_workflow(PI_WORKFLOW)
    spec.steps[0].config["max_pages"] = 1
    result = await run_workflow(
        spec, registry, inputs, ToolContext(job_id="truncated", storage=LocalStorage(PDF_FIXTURES))
    )
    report = await prepare_pi_review(result, registry)
    assert not report["coverage"]["complete"]
    assert report["coverage"]["truncated"] and report["coverage"]["unprocessed_pages"] == [2]
    assert "missing" in report["coverage"]["missing_sections"]
    assert report["overall_eligibility"] == "pending"
    no_sections = deepcopy(result)
    no_sections["sections"] = []
    empty_review = await prepare_pi_review(no_sections, registry)
    assert empty_review["drafts"] == [] and not empty_review["validation"]["passed"]
    assert {i["code"] for i in empty_review["validation"]["issues"]} == {"missing_sections"}

    full = await run_workflow(
        load_workflow(PI_WORKFLOW),
        registry,
        inputs,
        ToolContext(job_id="links", storage=LocalStorage(PDF_FIXTURES)),
    )
    assert full["sections"]
    full["sections"][0]["source_block_ids"] = ["not-present"]
    bad_links = await prepare_pi_review(full, registry)
    assert not bad_links["validation"]["passed"]
    assert "unknown_source_block" in bad_links["drafts"][0]["review_reasons"]
    assert bad_links["drafts"][0]["source_block_ids"] == ["not-present"]
    _save("incomplete-pi-review.json", report)
    _save("invalid-source-pi-review.json", bad_links)


async def test_pi_agent_rejects_missing_pdf_fields_and_unavailable_version():
    registry = build_registry(include_catalog=True)
    spec = load_workflow(PI_WORKFLOW)
    inputs = _inputs(PDF_FIXTURES / "pi_extraction.pdf")
    del inputs["file"]["object_key"]
    with pytest.raises(WorkflowSpecError, match="DocumentRef"):
        await run_workflow(spec, registry, inputs, ToolContext(job_id="invalid-input"))
    spec.steps[1].version = "21.0.0"
    with pytest.raises(WorkflowSpecError, match="pi_section_extract@21.0.0"):
        validate_workflow_definition(spec, registry)
    with pytest.raises(WorkflowSpecError, match="envelope"):
        await prepare_pi_review({"sections": []}, registry)


async def test_shared_pi_worker_resumes_after_pdf_checkpoint(transport):
    t, x = transport, transport.execution
    inputs = _inputs(PDF_FIXTURES / "pi_extraction.pdf")
    pinned = publish_fixture_workflow(
        t,
        PI_WORKFLOW,
        {
            "taxonomy": inputs["taxonomy"],
            "required_section_codes": inputs["required_section_codes"],
        },
    )
    source = t.source
    latest = t.s3.put_object(
        Bucket=source["bucket"], Key=source["object_key"], Body=b"fixture overwritten after pinning"
    )["VersionId"]
    assert latest != source["s3_version_id"]
    with connect(x.worker_dsn) as scoped:
        scoped.execute("SELECT set_config('app.current_tenant_id', %s, true)", (str(x.tenant + 1),))
        assert (
            scoped.execute(
                "SELECT id FROM agent.execution_jobs WHERE id=%s", (x.event.job_id,)
            ).fetchone()
            is None
        )
    t.submit()
    t.run_cli(
        code="""
import os
from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.worker.__main__ import main
save = SharedPostgresJobStore.save_checkpoint
def save_and_exit(store, job, step_id, *args):
    committed = save(store, job, step_id, *args)
    if step_id == 'extract' and committed:
        os._exit(75)
    return committed
SharedPostgresJobStore.save_checkpoint = save_and_exit
main(['run-shared-worker', '--once'])
""",
        expected=75,
    )
    rows = x.sql(
        "SELECT step_id,fencing_token FROM agent.execution_steps WHERE job_id=%s", x.event.job_id
    )
    assert rows == [{"step_id": "extract", "fencing_token": 1}]
    assert not x.result() and not x.events("done")
    x.expire()
    t.run_cli()
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    assert retry.event_id != x.event.event_id
    t.submit(retry)
    t.run_cli(
        code="""
from agent_studio.runtime import workflow_runner
from agent_studio.worker.__main__ import main
execute = workflow_runner.execute_tool
async def refuse_pdf(registry, name, version, inputs, context):
    if name == 'pdf_extract':
        raise AssertionError('Published PDF checkpoint was repeated')
    return await execute(registry, name, version, inputs, context)
workflow_runner.execute_tool = refuse_pdf
main(['run-shared-worker', '--once'])
"""
    )
    done = t.assert_done()
    assert t.done_messages() == [done]
    assert x.sql(
        "SELECT count(*) AS count FROM agent.processed_events WHERE job_id=%s", x.event.job_id
    ) == [{"count": 2}]
    rows = x.sql(
        "SELECT step_id,fencing_token FROM agent.execution_steps "
        "WHERE job_id=%s ORDER BY step_index",
        x.event.job_id,
    )
    assert rows == [
        {"step_id": "extract", "fencing_token": 1},
        {"step_id": "sections", "fencing_token": 2},
    ]
    (persisted,) = x.result()
    result = persisted["result_payload"]
    assert result["source"]["sha256"] == source["sha256"]
    assert result["sections"] and persisted["result_sha256"] is None
    assert result["overall_eligibility"] == "pending"
    review = await prepare_pi_review(result, build_registry(include_catalog=True))
    _save(
        "shared-pi-evidence.json",
        {
            "workflow": pinned["agent_slug"],
            "pins": pinned,
            "request": x.event.model_dump(mode="json"),
            "retry": retry.model_dump(mode="json"),
            "done": done,
            "worker_status": x.job()["status"],
            "result_status": persisted["outcome"],
            "import_status": persisted["import_status"],
            "result_sha256": persisted["result_sha256"],
            "foreign_tenant_job_visible": False,
            "checkpoint_rows": rows,
            "interruption_exit": 75,
            "pinned_s3_version": source["s3_version_id"],
            "latest_s3_version": latest,
        },
    )
    _save("shared-pi-result.json", result)
    _save("shared-pi-review.json", review)
