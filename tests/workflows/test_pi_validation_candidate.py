import json
import os
from hashlib import sha256
from pathlib import Path

import pytest
from psycopg import connect

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.application.pi_review import prepare_pi_review
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.document import DocumentRef
from agent_studio.contracts.shared_worker import SharedEvent
from agent_studio.core.exceptions import AgentStudioError, InvalidToolError, ToolInputError
from agent_studio.runtime.workflow_definition import validate_workflow_definition
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.base import ToolContext
from agent_studio.tools.pharma.coverage_validation.canonical_tool import CoverageValidatorTool
from agent_studio.tools.pharma.output_validation.pi_result import PiResultValidatorTool
from agent_studio.tools.pharma.output_validation.tool import OutputValidate
from agent_studio.worker.shared_service import build_shared_service
from tests.test_shared_postgres_worker import execution as execution
from tests.test_shared_transport import transport as transport
from tests.tools.catalog.test_catalog_integration import publish_fixture_workflow
from tests.tools.document.pdf_extraction.acceptance_support import PDF_FIXTURES, acceptance_registry
from tests.workflows.test_pi_agent import PI_WORKFLOW, _inputs, _named_pdf

V2 = PI_WORKFLOW.with_name("pi_validation_candidate_v2.yaml")
RICH = PDF_FIXTURES / "rich_pdf_pi_validation_candidate.yaml"
PIN = ("pi_result_validator", "1.0.0")


def _save(name: str, value: dict) -> None:
    if output := os.environ.get("AGENT_STUDIO_PI_VALIDATOR_EVIDENCE"):
        (Path(output) / name).write_text(
            json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )


@pytest.fixture(scope="module")
def registry():
    return build_registry(include_catalog=True, include_pi_validation_candidate=True)


@pytest.fixture
def payload():
    block = {"block_id": "a", "type": "paragraph", "text": "First PI paragraph", "page_number": 1}
    table = {
        "block_id": "b",
        "type": "table",
        "text": "",
        "table_rows": [["table"]],
        "page_number": 2,
    }
    return {
        "source": {
            "document_id": "synthetic",
            "page_count": 2,
            "pages": [{"page_number": 1, "blocks": [block]}, {"page_number": 2, "blocks": [table]}],
            "reading_order": ["a", "b"],
        },
        "extraction": {
            "document_id": "synthetic",
            "taxonomy_id": "test",
            "taxonomy_version": "1",
            "sections": [
                {
                    "section_id": "sec",
                    "taxonomy_code": "A",
                    "title": "Synthetic",
                    "content": "First PI paragraph\ntable",
                    "page_start": 1,
                    "page_end": 2,
                    "source_block_ids": ["a", "b"],
                }
            ],
        },
        "taxonomy": {
            "taxonomy_id": "test",
            "version": "1",
            "entries": [
                {"code": "A", "title": "Synthetic"},
                {"code": "B", "title": "Not present"},
            ],
        },
        "required_section_codes": ["A"],
        "source_identity": {"document_id": "synthetic", "revision": "rev", "sha256": "a" * 64},
        "completeness": {"total_pages": 2, "extracted_pages": 2, "truncated": False},
        "table_references": {"sec": ["b"]},
    }


@pytest.fixture
def context():
    return ToolContext(
        job_id="validation",
        trusted_documents=(
            DocumentRef(
                document_id="synthetic", object_key="fixture", version_id="rev", sha256="a" * 64
            ),
        ),
    )


async def test_warnings_and_unassigned_blocks_remain_visible_with_complete_coverage(
    registry, payload, context
):
    payload["source"]["warnings"] = [{"code": "partial_ocr", "message": "Review the source"}]
    payload["source"]["pages"][0]["blocks"].insert(
        0, {"block_id": "cover", "type": "paragraph", "text": "Cover", "page_number": 1}
    )
    payload["source"]["reading_order"].insert(0, "cover")
    payload["extraction"]["unassigned_block_ids"] = ["cover"]
    report = await registry.get(*PIN).invoke({}, payload, context)
    assert report.coverage.complete and report.structural.passed and report.validated
    assert report.coverage.processed_pages == [1, 2]
    assert report.warnings.document[0].code == "partial_ocr"
    assert report.review_required and report.overall_eligibility == "pending"
    assert {"unassigned_source_blocks", "extraction_warnings"} <= set(report.review_reasons)
    assert report.table_block_ids == {"sec": ["b"]}
    _save("validator-example-input.json", payload)
    _save("validator-example-output.json", report.model_dump(mode="json"))


@pytest.mark.parametrize(
    "case", ["required", "missing_page", "duplicate_page", "unreadable", "image_only", "truncated"]
)
async def test_unprocessed_or_incomplete_evidence_does_not_validate(
    registry, payload, context, case
):
    if case == "required":
        payload["required_section_codes"].append("B")
    elif case == "missing_page":
        payload["completeness"]["total_pages"] = 3
    elif case == "duplicate_page":
        payload["source"]["pages"][1]["page_number"] = 1
        payload["source"]["pages"][1]["blocks"][0]["page_number"] = 1
    elif case == "unreadable":
        payload["source"]["pages"][1]["blocks"][0]["table_rows"] = [[" "]]
    elif case == "image_only":
        payload["source"]["pages"][1]["blocks"][0].update(type="image", table_rows=None, text="alt")
    else:
        payload["completeness"]["truncated"] = True
    report = await registry.get(*PIN).invoke({}, payload, context)
    assert not report.validated and report.overall_eligibility == "pending"
    if case == "required":
        assert report.coverage.missing_sections == ["B"]
    elif case == "duplicate_page":
        assert report.coverage.duplicate_page_refs == [1]
        assert not report.structural.passed
    elif case == "truncated":
        assert report.coverage.truncated
    else:
        assert report.coverage.unprocessed_pages == [3 if case == "missing_page" else 2]


@pytest.mark.parametrize(
    ("case", "issue"),
    [
        ("block", "unknown_source_block"),
        ("order", "source_block_order"),
        ("range", "invalid_section_page"),
        ("taxonomy", "pi_taxonomy_mismatch"),
        ("code", "pi_unknown_taxonomy_code"),
        ("table", "pi_invalid_table_references"),
        ("unassigned", "pi_invalid_unassigned_blocks"),
        ("unaccounted", "pi_unaccounted_source_blocks"),
        ("document", "pi_source_identity_mismatch"),
        ("revision", "pi_source_identity_mismatch"),
        ("checksum", "pi_source_identity_mismatch"),
        ("reader", "pi_source_identity_mismatch"),
    ],
)
async def test_structurally_invalid_results_remain_pending(registry, payload, context, case, issue):
    section = payload["extraction"]["sections"][0]
    if case == "block":
        section["source_block_ids"] = ["unknown", "b"]
    elif case == "order":
        section["source_block_ids"].reverse()
    elif case == "range":
        section["page_end"] = 3
    elif case == "taxonomy":
        payload["extraction"]["taxonomy_version"] = "unexpected"
    elif case == "code":
        section["taxonomy_code"] = "unknown"
    elif case == "table":
        payload["table_references"]["sec"] = ["a"]
    elif case == "unassigned":
        payload["extraction"]["unassigned_block_ids"] = ["a", "a"]
    elif case == "unaccounted":
        payload["source"]["pages"][0]["blocks"].append(
            {"block_id": "omitted", "type": "paragraph", "text": "Uncited", "page_number": 1}
        )
        payload["source"]["reading_order"].insert(0, "omitted")
    elif case == "document":
        payload["extraction"]["document_id"] = "different"
    elif case == "revision":
        payload["source_identity"]["revision"] = "another-version"
    elif case == "checksum":
        payload["source_identity"]["sha256"] = "b" * 64
    else:
        payload["observed_source"] = payload["source_identity"] | {"sha256": "c" * 64}
    report = await registry.get(*PIN).invoke({}, payload, context)
    assert not report.validated and not report.structural.passed
    assert report.overall_eligibility == "pending" and report.review_required
    assert issue in {row.code for row in report.structural.issues}


async def test_unverified_source_and_malformed_input(registry, payload):
    tool = registry.get(*PIN)
    context = ToolContext(job_id="no-trusted-source")
    report = await tool.invoke({}, payload, context)
    assert report.structural.passed and report.coverage.complete and not report.validated
    assert report.source_check.status == "unverified"
    payload["source_identity"]["sha256"] = "invalid"
    with pytest.raises(ToolInputError, match="pi_result_validator"):
        await tool.invoke({}, payload, context)


async def test_truncation_blocks_validation_even_with_relaxed_coverage_policy(
    registry, payload, context
):
    payload["completeness"]["truncated"] = True
    report = await registry.get(*PIN).invoke(
        {"coverage": {"fail_on_truncation": False}}, payload, context
    )
    assert report.structural.passed and report.coverage.complete
    assert report.coverage.truncated and not report.validated


async def test_cms_preview_flags_utf16_limits_and_leaves_source_untouched(registry, payload):
    section = payload["extraction"]["sections"][0]
    section.update(title="📄" * 101, section_number="📄" * 21, content="📄" * 250_001)
    result = payload["extraction"] | {
        "source": payload["completeness"]
        | {
            "document": payload["source"],
            "revision": "rev",
            "sha256": "a" * 64,
        },
        "review_policy": {
            "taxonomy": payload["taxonomy"],
            "required_section_codes": payload["required_section_codes"],
        },
        "overall_eligibility": "pending",
    }
    preview = await prepare_pi_review(result, registry)
    [draft] = preview["drafts"]
    assert set(draft["review_reasons"]) >= {
        "cms_section_name_out_of_limits",
        "cms_section_code_out_of_limits",
        "cms_section_content_out_of_limits",
    }
    assert draft["reviewed_section_preview"] == {
        "section_name": section["title"],
        "section_code": section["section_number"],
        "content": section["content"],
    }


async def test_section_review_is_reported_separately(registry, payload, context):
    section = payload["extraction"]["sections"][0]
    section.update(review_required=True, review_reasons=["extractor_ambiguity"])
    report = await registry.get(*PIN).invoke({}, payload, context)
    assert report.structural.passed and not report.validated
    assert report.coverage.review_sections == ["A"]
    assert report.section_review[0].reasons == ["extractor_ambiguity"]
    assert report.section_review[0].source_index == 0


def test_candidate_isolation_and_registry_metadata(registry):
    default = build_registry(include_catalog=True)
    assert not default.has(*PIN) and not registry.has("pdf_extract", "3.1.0")
    with pytest.raises(InvalidToolError, match="not enabled"):
        default.register(PiResultValidatorTool(default))
    assert "pi_result_validator@1.0.0" not in registry.production_keys()
    metadata = registry.describe_one(*PIN)
    assert metadata["production_ready"] is False
    assert metadata["registration_status"] == "pending_contract_approval"
    assert len(metadata["metadata_sha256"]) == 64
    validate_workflow_definition(load_workflow(V2), registry)
    _save("candidate-metadata.json", metadata)


@pytest.mark.parametrize("case", ["single", "multicolumn", "named", "rotated"])
async def test_existing_readers_share_validator_and_keep_native_evidence(case, registry, tmp_path):
    if case in {"single", "multicolumn"}:
        middle = "_multicolumn" if case == "multicolumn" else ""
        pdf = PDF_FIXTURES / f"pi_extraction{middle}.pdf"
        inputs = _inputs(pdf, f"pi{middle}_pdf_job.json")
    else:
        pdf = tmp_path / "named.pdf"
        _named_pdf(pdf, rotation=90 if case == "rotated" else 0)
        inputs = _inputs(pdf)
        titles = ("Indications and usage", "Dosage and administration", "Warnings and precautions")
        codes = ("indication", "dosage", "warning")
        inputs["taxonomy"] = {
            "taxonomy_id": "synthetic-named",
            "version": "1.0.0",
            "entries": [{"code": c, "title": t} for c, t in zip(codes, titles, strict=True)],
        }
        inputs["required_section_codes"] = list(codes)
    context = ToolContext(
        job_id=case,
        storage=LocalStorage(pdf.parent),
        trusted_documents=(DocumentRef.model_validate(inputs["file"]),),
    )
    rich_registry = acceptance_registry()
    rich_registry.register(CoverageValidatorTool())
    rich_registry.register(OutputValidate())
    rich_registry.register(PiResultValidatorTool(rich_registry))
    v2 = await run_workflow(load_workflow(V2), registry, inputs, context)
    rich = await run_workflow(load_workflow(RICH), rich_registry, inputs, context)
    expected_pages = [1] if case in {"named", "rotated"} else [1, 2]
    for result in (v2, rich):
        report = result["pi_validation"]
        assert report["coverage"]["processed_pages"] == expected_pages
        assert report["structural"]["passed"], report["structural"]["issues"]
        assert report["coverage"]["complete"] and report["validated"], report
        assert report["review_required"] and result["overall_eligibility"] == "pending"
        assert result["sections"] and all(
            section["source_block_ids"] for section in result["sections"]
        )
    review = await prepare_pi_review(v2, registry)
    assert review["worker_validation"] == v2["pi_validation"]
    assert review["cms_selection_limit"] == 60
    for index, (section, draft) in enumerate(zip(v2["sections"], review["drafts"], strict=True)):
        editable = draft["reviewed_section_preview"]
        assert set(editable) == {"section_name", "section_code", "content"}
        assert editable["content"] == section["content"] and draft["source_index"] == index
        assert draft["source_block_ids"] == section["source_block_ids"]
        assert (
            draft["table_block_ids"]
            == v2["pi_validation"]["table_block_ids"][section["section_id"]]
        )
    if case == "multicolumn":
        sentence = "Left column ends section 4.1."
        assert all(sentence not in s["content"] for s in v2["sections"])
        assert any(sentence in s["content"] for s in rich["sections"])
    if case == "rotated":
        [asset] = rich["rich"]["assets"]
        assert (
            sha256((pdf.parent / asset["object_key"]).read_bytes()).hexdigest() == asset["sha256"]
        )
    _save(f"{case}-v2-validated.json", v2)
    _save(f"{case}-rich-validated.json", rich)
    _save(f"{case}-cms-review.json", review)


async def test_shared_candidate_resumes_at_validator_and_commits_once(transport, registry):
    t, x = transport, transport.execution
    t.settings.isolated_pi_validation_candidate = True
    with pytest.raises(AgentStudioError, match="explicitly approved regular or isolated runtime"):
        with build_shared_service(t.settings.model_copy(update={"isolated_test": False})):
            pytest.fail("Candidate reached production composition")
    inputs = _inputs(PDF_FIXTURES / "pi_extraction.pdf")
    pins = publish_fixture_workflow(
        t,
        V2,
        {key: inputs[key] for key in ("taxonomy", "required_section_codes")},
        candidate_metadata=registry.describe_one(*PIN),
    )
    source = t.source
    latest = t.s3.put_object(
        Bucket=source["bucket"], Key=source["object_key"], Body=b"not the pinned PDF"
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
        expected=76,
        code="""
import os
from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.worker.__main__ import main
save = SharedPostgresJobStore.save_checkpoint
def save_and_exit(store, job, step_id, *args):
    committed = save(store, job, step_id, *args)
    if step_id == 'sections' and committed:
        os._exit(76)
    return committed
SharedPostgresJobStore.save_checkpoint = save_and_exit
main(['run-shared-worker', '--once'])
""",
    )
    query = (
        "SELECT step_id,tool_name,tool_version,fencing_token,input_payload "
        "FROM agent.execution_steps WHERE job_id=%s ORDER BY step_index"
    )
    before = x.sql(query, x.event.job_id)
    assert [(row["step_id"], row["fencing_token"]) for row in before] == [
        ("extract", 1),
        ("sections", 1),
    ]
    assert not x.result() and not x.events("done")
    x.expire()
    t.run_cli()
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    assert retry.event_id != x.event.event_id
    t.submit(retry)
    t.run_cli(
        code="""
from agent_studio.runtime import workflow_runner
from agent_studio.adapters.s3_storage import CmsS3Storage
from agent_studio.worker.__main__ import main
execute = workflow_runner.execute_tool
async def only_validator(registry, name, version, inputs, context):
    assert (name, version) == ('pi_result_validator', '1.0.0'), 'checkpoint repeated'
    return await execute(registry, name, version, inputs, context)
async def no_reread(*args):
    raise AssertionError('pinned PDF was reread')
workflow_runner.execute_tool = only_validator
CmsS3Storage.read_document = no_reread
main(['run-shared-worker', '--once'])
"""
    )
    done = t.assert_done()
    assert t.done_messages() == [done]
    assert len(x.events("done")) == 1
    rows = x.sql(query, x.event.job_id)
    assert rows[:2] == before
    validator = rows[2]
    assert [
        (r["step_id"], r["tool_name"], r["tool_version"], r["fencing_token"]) for r in rows
    ] == [
        ("extract", "pdf_extract", "2.0.0", 1),
        ("sections", "pi_section_extract", "2.0.0", 1),
        ("validate", *PIN, 2),
    ]
    assert (
        validator["input_payload"]["_agent_worker_checkpoint"]["tool_metadata_sha256"]
        == (registry.describe_one(*PIN)["metadata_sha256"])
    )
    (persisted,) = x.result()
    result = persisted["result_payload"]
    assert result["source"]["sha256"] == source["sha256"]
    assert result["pi_validation"]["validated"]
    assert result["pi_validation"]["source_check"]["status"] == "verified"
    assert result["overall_eligibility"] == "pending" and persisted["result_sha256"] is None
    assert persisted["import_status"] == "not_applicable"
    _save("shared-validated-result.json", result)
    _save("shared-cms-review.json", await prepare_pi_review(result, registry))
    _save(
        "shared-recovery.json",
        {
            "pins": pins,
            "interruption_exit": 76,
            "pinned_s3_version": source["s3_version_id"],
            "latest_s3_version": latest,
            "checkpoints_before": before,
            "checkpoints_after": rows,
            "start_id": str(x.event.event_id),
            "retry_id": str(retry.event_id),
            "completion": done,
            "authoritative_results": len(x.result()),
            "logical_completion_events": len(x.events("done")),
            "import_status": persisted["import_status"],
            "result_sha256": persisted["result_sha256"],
            "final_job_status": x.job()["status"],
            "foreign_tenant_can_read": False,
        },
    )


async def test_shared_candidate_keeps_incomplete_result_pending(transport, registry):
    t = transport
    t.settings.isolated_pi_validation_candidate = True
    inputs = _inputs(PDF_FIXTURES / "pi_extraction.pdf")
    inputs["taxonomy"]["entries"].append({"code": "absent", "title": "Absent fixture section"})
    inputs["required_section_codes"].append("absent")
    publish_fixture_workflow(
        t,
        V2,
        {key: inputs[key] for key in ("taxonomy", "required_section_codes")},
        candidate_metadata=registry.describe_one(*PIN),
    )
    t.submit()
    t.run_cli()
    t.assert_done()
    (persisted,) = t.execution.result()
    result = persisted["result_payload"]
    assert not result["pi_validation"]["validated"]
    assert result["pi_validation"]["coverage"]["missing_sections"] == ["absent"]
    assert (
        result["overall_eligibility"] == "pending"
        and persisted["import_status"] == "not_applicable"
    )
    _save("shared-incomplete-result.json", result)
