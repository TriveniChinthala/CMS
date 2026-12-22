"""P08-A acceptance for the canonical rich PI workflow and isolated shared Worker."""

import json
import os
from copy import deepcopy
from hashlib import sha256
from pathlib import Path

import pymupdf
import pytest
from jsonschema import Draft202012Validator
from psycopg import connect
from pydantic import ValidationError

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.document import DocumentRef
from agent_studio.contracts.shared_worker import SharedEvent
from agent_studio.core.exceptions import AgentStudioError, InvalidToolError
from agent_studio.runtime.registry import compute_tool_metadata_hash
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.base import ToolContext
from agent_studio.tools.document.pdf_extraction.pi_compatible import (
    RichPdfPiCaptureTool,
    RichPdfWithPiEvidence,
)
from agent_studio.worker.shared_service import build_shared_service
from tests.test_shared_postgres_worker import execution as execution
from tests.test_shared_transport import transport as transport
from tests.tools.catalog.test_catalog_integration import PUBLISHED, publish_fixture_workflow
from tests.tools.document.pdf_extraction.acceptance_support import PDF_FIXTURES
from tests.workflows.test_pi_agent import _inputs, _named_pdf

WORKFLOW = (
    Path(__file__).resolve().parents[2] / "workflows/canonical/rich_pdf_pi_readiness_candidate.yaml"
)
READER = ("pdf_extract", "3.1.0")
PROJECTOR = ("rich_pdf_project_pi", "0.1.0")
EXTRACTOR = ("pi_section_extract", "2.0.0")
VALIDATOR = ("pi_result_validator", "1.0.0")
PINS = (READER, PROJECTOR, EXTRACTOR, VALIDATOR)
CANDIDATES = (READER, PROJECTOR, VALIDATOR)


@pytest.fixture(scope="module")
def registry():
    return build_registry(
        include_catalog=True,
        include_rich_pi_candidate=True,
        include_pi_validation_candidate=True,
    )


def save_evidence(filename, value):
    if target := os.environ.get("AGENT_STUDIO_P08_EVIDENCE"):
        (Path(target) / filename).write_text(
            json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )


def test_rich_catalog_pins_remain_opt_in_and_match_the_wire_contract(registry):
    default = build_registry(include_catalog=True)
    assert all(not default.has(*pin) for pin in CANDIDATES)
    with pytest.raises(InvalidToolError, match="not enabled"):
        default.register(RichPdfPiCaptureTool())
    validator_only = build_registry(include_catalog=True, include_pi_validation_candidate=True)
    assert not validator_only.has(*READER) and not validator_only.has(*PROJECTOR)
    assert not registry.has("pi_layout_probe", "0.1.0")
    assert not registry.has("human_approval", "1.0.0")
    entries = [registry.describe_one(*pin) for pin in PINS]
    for entry in entries:
        assert entry["metadata_sha256"] == compute_tool_metadata_hash(entry)
    for pin in CANDIDATES:
        row = registry.describe_one(*pin)
        assert not row["production_ready"]
        assert row["registration_status"] == "pending_contract_approval"
        assert "@".join(pin) not in registry.production_keys()
    for name, version in (("pdf_extract", "2.0.0"), EXTRACTOR):
        row = registry.describe_one(name, version)
        assert row["metadata_sha256"] == PUBLISHED[name]["metadata_sha256"]
    save_evidence("tool-catalog-proposal.json", entries)


@pytest.mark.parametrize("case", ["single", "multicolumn"])
async def test_canonical_rich_pi_retains_native_tables_and_section_evidence(
    case, registry, tmp_path
):
    suffix = "" if case == "single" else "_multicolumn"
    pdf = tmp_path / f"pi_extraction{suffix}.pdf"
    pdf.write_bytes((PDF_FIXTURES / pdf.name).read_bytes())
    inputs = _inputs(pdf, f"pi{suffix}_pdf_job.json")
    context = ToolContext(
        job_id=f"p08-{case}",
        storage=LocalStorage(tmp_path),
        trusted_documents=(DocumentRef.model_validate(inputs["file"]),),
    )
    checkpoints = {}

    async def checkpoint(step, output):
        checkpoints[step] = output

    spec = load_workflow(WORKFLOW)
    result = await run_workflow(spec, registry, inputs, context, save_checkpoint=checkpoint)
    validation = result["pi_validation"]
    assert validation["validated"] and validation["structural"]["passed"]
    assert validation["coverage"]["complete"] and validation["source_check"]["status"] == "verified"
    assert validation["review_required"] and result["overall_eligibility"] == "pending"
    assert [(step.tool, step.version) for step in spec.steps] == list(PINS)
    for checkpoint_id, pin in zip(checkpoints, PINS, strict=True):
        Draft202012Validator(registry.describe_one(*pin)["output_schema"]).validate(
            checkpoints[checkpoint_id]
        )
    projection_input = registry.describe_one(*PROJECTOR)["input_schema"]
    Draft202012Validator(projection_input).validate(checkpoints["extract"])
    projection = result["projection"]
    assert (
        projection["source_sha256"] == result["rich"]["source_sha256"] == inputs["file"]["sha256"]
    )
    blocks = {
        block["block_id"]: block
        for page in projection["document"]["pages"]
        for block in page["blocks"]
    }
    assert projection["document"]["reading_order"] == list(blocks)
    assert projection["source_items"].keys() == blocks.keys()
    assert any(block["table_rows"] for block in blocks.values())
    assert any(validation["table_block_ids"].values())
    assert all(
        section["page_start"] <= blocks[bid]["page_number"] <= section["page_end"]
        for section in result["sections"]
        for bid in section["source_block_ids"]
    )
    assert any(
        item["content"]["lines"][0]["spans"]
        for item in result["rich"]["extraction"]["items"]
        if item["kind"] == "text" and item["content"]["lines"]
    )
    if case == "multicolumn":
        assert any("Left column ends section 4.1." in row["content"] for row in result["sections"])
        assert set(projection["layout"]["columns_by_block"].values()) == {1, 2}
    else:
        table = next(
            item["content"]
            for item in result["rich"]["extraction"]["items"]
            if item["kind"] == "table"
        )
        assert any(cell["text"].strip() and cell["bbox"] for cell in table["cells"])
        for change in (
            {"column": table["column_count"]},
            {"rowspan": table["row_count"] + 1},
            {"colspan": 0},
        ):
            invalid = deepcopy(checkpoints["extract"])
            captured_table = next(
                item["content"]
                for item in invalid["rich"]["extraction"]["items"]
                if item["kind"] == "table"
            )
            captured_table["cells"][0].update(change)
            with pytest.raises(ValidationError, match="cell does not match its grid"):
                RichPdfWithPiEvidence.model_validate(invalid)
    save_evidence(f"{case}-canonical-result.json", result)
    if case == "single":
        save_evidence("single-checkpoint-outputs.json", checkpoints)


def _rotated_policy(pdf):
    _named_pdf(pdf, rotation=90)
    return {
        "taxonomy": {
            "taxonomy_id": "synthetic-named",
            "version": "1.0.0",
            "entries": [
                {"code": "indication", "title": "Indications and usage"},
                {"code": "dosage", "title": "Dosage and administration"},
                {"code": "warning", "title": "Warnings and precautions"},
            ],
        },
        "required_section_codes": ["indication", "dosage", "warning"],
    }


def test_isolated_worker_recovers_rich_pi_without_reextracting(transport, registry, tmp_path):
    t, x = transport, transport.execution
    t.settings.isolated_rich_pi_candidate = True
    with pytest.raises(AgentStudioError, match="isolated artifacts and PI validation"):
        with build_shared_service(t.settings):
            pytest.fail("Candidate started without isolated artifact or validator gates")
    t.settings.isolated_artifacts = True
    t.settings.isolated_pi_validation_candidate = True
    with pytest.raises(AgentStudioError, match="explicitly approved regular or isolated runtime"):
        with build_shared_service(t.settings.model_copy(update={"isolated_test": False})):
            pytest.fail("Candidate reached non-isolated composition")

    pdf = tmp_path / "rotated.pdf"
    policy = _rotated_policy(pdf)
    data = pdf.read_bytes()
    digest = sha256(data).hexdigest()
    bucket, key = t.source["bucket"], t.source["object_key"]
    version = t.s3.put_object(Bucket=bucket, Key=key, Body=data)["VersionId"]

    def pin(ref, storage, _):
        ref["sha256"] = digest
        storage.update(s3_version_id=version, sha256=digest, size_bytes=len(data))

    t.mutate_manifest(pin)
    metadata = tuple(registry.describe_one(*candidate) for candidate in CANDIDATES)
    pins = publish_fixture_workflow(t, WORKFLOW, policy, candidate_tools=metadata)
    assert set(pins["tools"]) == {"@".join(pin) for pin in PINS}
    overwritten = t.s3.put_object(Bucket=bucket, Key=key, Body=b"invalid latest PDF")["VersionId"]
    assert version != overwritten
    t.submit()
    t.run_cli(
        expected=78,
        code="""
import os
from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.worker.__main__ import main
save = SharedPostgresJobStore.save_checkpoint
def stop_after_section(store, job, step_id, *args):
    committed = save(store, job, step_id, *args)
    if step_id == 'sections' and committed:
        os._exit(78)
    return committed
SharedPostgresJobStore.save_checkpoint = stop_after_section
main(['run-shared-worker', '--once'])
""",
    )
    query = (
        "SELECT step_id,tool_name,tool_version,attempt,fencing_token,input_payload,output_payload "
        "FROM agent.execution_steps WHERE job_id=%s ORDER BY step_index"
    )
    before = x.sql(query, x.event.job_id)
    assert [(row["step_id"], row["fencing_token"]) for row in before] == [
        ("extract", 1),
        ("project", 1),
        ("sections", 1),
    ]
    capture = RichPdfWithPiEvidence.model_validate(before[0]["output_payload"])
    assert capture.rich.source_sha256 == digest and capture.rich.pages[0].rotation == 90
    (asset,) = capture.rich.assets
    assert asset.object_key.startswith(f"artifacts/{x.tenant}/{x.event.job_id}/")
    body = t.s3.get_object(Bucket=t.settings.artifact_bucket, Key=asset.object_key)["Body"].read()
    assert len(body) == asset.size_bytes and sha256(body).hexdigest() == asset.sha256
    pixmap = pymupdf.Pixmap(body)
    assert pixmap.height > pixmap.width
    if target := os.environ.get("AGENT_STUDIO_P08_EVIDENCE"):
        (Path(target) / "shared-rotated-artifact.png").write_bytes(body)
    assert not x.result() and not x.events("done")

    x.expire()
    t.run_cli()
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    assert retry.event_id != x.event.event_id
    t.submit(retry)
    t.run_cli(
        code="""
from agent_studio.adapters.s3_storage import CmsS3Storage
from agent_studio.runtime import workflow_runner
from agent_studio.worker.__main__ import main
execute = workflow_runner.execute_tool
async def only_validator(registry, name, version, inputs, context):
    assert (name, version) == ('pi_result_validator', '1.0.0'), 'checkpoint repeated'
    return await execute(registry, name, version, inputs, context)
async def no_storage_io(*args):
    raise AssertionError('completed Reader repeated storage I/O')
workflow_runner.execute_tool = only_validator
CmsS3Storage.read_document = no_storage_io
CmsS3Storage.write_artifact = no_storage_io
main(['run-shared-worker', '--once'])
""",
    )
    done = t.assert_done()
    assert t.done_messages() == [done]
    rows = x.sql(query, x.event.job_id)
    assert rows[:3] == before
    assert [(row["tool_name"], row["tool_version"]) for row in rows] == list(PINS)
    assert [row["fencing_token"] for row in rows] == [1, 1, 1, 2]
    for row, pin in zip(rows, PINS, strict=True):
        metadata = pins["tools"]["@".join(pin)]["metadata_sha256"]
        assert row["input_payload"]["_agent_worker_checkpoint"]["tool_metadata_sha256"] == metadata

    (persisted,) = x.result()
    result = persisted["result_payload"]
    assert persisted["result_sha256"] is None and persisted["import_status"] == "not_applicable"
    assert result["rich"] == before[0]["output_payload"]["rich"]
    assert result["projection"] == before[1]["output_payload"]
    assert result["pi_validation"]["validated"] and result["overall_eligibility"] == "pending"
    assert result["pi_validation"]["source_check"]["status"] == "verified"
    assert {section["taxonomy_code"] for section in result["sections"]} == set(
        policy["required_section_codes"]
    )
    assert result["unassigned_block_ids"]

    with connect(x.worker_dsn) as foreign:
        foreign.execute(
            "SELECT set_config('app.current_tenant_id', %s, true)", (str(x.tenant + 1),)
        )
        assert (
            foreign.execute(
                "SELECT 1 FROM agent.execution_results WHERE job_id=%s", (x.event.job_id,)
            ).fetchone()
            is None
        )
        assert not foreign.execute(
            "SELECT has_table_privilege(current_user,'public.pi_sections','INSERT')"
        ).fetchone()[0]

    t.submit(retry)
    t.run_cli()
    assert not t.done_messages()
    assert x.job()["attempt"] == 2 and len(x.events("done")) == 1
    assert x.sql(
        "SELECT count(*) AS n FROM agent.processed_events WHERE job_id=%s", x.event.job_id
    ) == [{"n": 2}]
    save_evidence("shared-rotated-result.json", result)
    save_evidence(
        "shared-rich-recovery.json",
        {
            "pins": pins,
            "pinned_s3_version": version,
            "overwritten_latest_version": overwritten,
            "artifact": asset.model_dump(mode="json"),
            "interruption_exit": 78,
            "restored": [row["step_id"] for row in before],
            "checkpoint_fences": [row["fencing_token"] for row in rows],
            "attempts": x.job()["attempt"],
            "completion": done,
            "logical_completion_events": len(x.events("done")),
            "deduplicated_requests": 2,
            "final_job_status": x.job()["status"],
            "import_status": persisted["import_status"],
            "result_sha256": persisted["result_sha256"],
        },
    )
