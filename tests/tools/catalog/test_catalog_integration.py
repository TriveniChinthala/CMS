import json
import os
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import pytest
import yaml
from jsonschema import Draft202012Validator
from psycopg import connect
from psycopg.types.json import Jsonb

from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.section import SectionExtractionResult
from agent_studio.contracts.shared_worker import SharedEvent
from agent_studio.core.exceptions import InvalidToolError, WorkflowSpecError
from agent_studio.ports.llm import LLMResponse
from agent_studio.runtime import workflow_runner
from agent_studio.runtime.workflow_definition import validate_workflow_definition
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.catalog.duplicate_check.pg_trgm_provider import PgTrgmClaimsProvider
from agent_studio.tools.catalog.duplicate_check.tool import DuplicateCheckTool
from agent_studio.tools.context import ToolContext
from agent_studio.tools.document.pdf_extraction.canonical_v2_models import PdfExtractOutput
from agent_studio.tools.document.pdf_extraction.pi_compatible import RichPdfPiCaptureTool
from agent_studio.worker.shared_execution import cms_document_digest
from tests.test_shared_postgres_worker import FIXTURE
from tests.test_shared_postgres_worker import execution as execution
from tests.test_shared_transport import transport as transport

CATALOG_FIXTURES = Path(__file__).parent / "fixtures"
PUBLISHED = {
    row["name"]: row
    for row in json.loads((CATALOG_FIXTURES / "published_tool_catalog.json").read_bytes())
}
CLAIM_TEXT = "Synthetic text A."


def _evidence(name, value):
    directory = os.environ.get("AGENT_STUDIO_TOOLS_EVIDENCE")
    if directory:
        (Path(directory) / name).write_text(json.dumps(value, indent=2), encoding="utf-8")


class FixtureModel:
    def __init__(self, *, fabricated_evidence=False):
        self.fabricated_evidence = fabricated_evidence
        self.calls = []

    async def generate(self, request):
        self.calls.append(request)
        body = json.loads(request.untrusted_data)
        if isinstance(body, dict) and "excerpts" in body:
            claims = [
                {
                    "claim_text": CLAIM_TEXT,
                    "claim_type": "efficacy",
                    "source_quote": CLAIM_TEXT,
                    "source_block_id": segment["source_block_id"],
                    "source_kind": "verbatim",
                }
                for segment in body["excerpts"]
                if CLAIM_TEXT in segment["text"]
            ]
            parsed = {"claims": claims}
        elif isinstance(body, dict) and "pi_sections" in body:
            section = body["pi_sections"][0]
            quote = "Fabricated citation" if self.fabricated_evidence else CLAIM_TEXT
            parsed = {
                "support_status": "supported",
                "evidence": [{"pi_section_id": section["pi_section_id"], "quote": quote}],
                "qualifier_notes": [],
            }
        else:
            parsed = {"fixture": True}
        return LLMResponse(text=json.dumps(parsed), parsed=parsed, model="deterministic-fixture")


def _inputs():
    return {
        "file": {
            "document_id": "synthetic-fixture",
            "object_key": FIXTURE.name,
            "sha256": sha256(FIXTURE.read_bytes()).hexdigest(),
        },
        "existing_claims": [{"id": 51, "claim_text": CLAIM_TEXT, "claim_type": "efficacy"}],
        "pi_sections": [
            {
                "pi_section_id": 12,
                "pi_document_id": 34,
                "section_name": "Fixture",
                "pi_version": "fixture-v1",
                "market_verified": True,
                "content": CLAIM_TEXT,
            }
        ],
        "optional_check": False,
    }


def test_all_eleven_canonical_tools_match_published_metadata_and_keep_gates():
    registry = build_registry(include_catalog=True)
    legacy = build_registry()
    assert set(PUBLISHED) == {name for name in registry.registered_names() if "." not in name}
    for name, expected in PUBLISHED.items():
        local = registry.describe_one(name, expected["version"])
        assert {
            key: local[key]
            for key in expected
            if key
            not in {
                "production_ready",
                "registration_status",
            }
        } == {
            key: expected[key]
            for key in expected
            if key
            not in {
                "production_ready",
                "registration_status",
            }
        }
        if name not in {"coverage_validator", "pdf_extract"}:
            assert local["production_ready"] is False
            assert not legacy.has(name, expected["version"])
    assert not registry.has("human_approval")
    assert not registry.has("pdf_extract", "3.0.0") and not registry.has("pdf_extract", "3.1.0")
    with pytest.raises(InvalidToolError):
        registry.register(RichPdfPiCaptureTool())


async def test_same_engine_runs_pi_and_full_claim_review_with_validated_references(monkeypatch):
    registry = build_registry(include_catalog=True)
    model = FixtureModel()
    context = ToolContext(
        execution_id="catalog-composition", storage=LocalStorage(FIXTURE.parent), llm=model
    )
    examples = {}
    execute = workflow_runner.execute_tool

    async def collect(registry, name, version, inputs, context):
        result = await execute(registry, name, version, inputs, context)
        metadata = PUBLISHED[name]
        serialized = result.model_dump(mode="json")
        for key, value in (
            ("input", inputs),
            ("config", context.config),
            ("output", serialized),
        ):
            Draft202012Validator(metadata[f"{key}_schema"]).validate(value)
        examples[name] = {"input": inputs, "config": context.config, "output": serialized}
        return result

    monkeypatch.setattr(workflow_runner, "execute_tool", collect)
    inputs = _inputs()
    pi = load_workflow(CATALOG_FIXTURES / "pi-two-tools.yaml")
    pi_result = await run_workflow(
        pi, registry, {"file": inputs["file"], "granularity": "sub"}, context
    )
    assert pi_result["sections"] and any(
        section["source_block_ids"] for section in pi_result["sections"]
    )

    checkpoints = {}

    async def save(step, result):
        checkpoints[step] = result

    spec = load_workflow(CATALOG_FIXTURES / "pdf-claim-review.yaml")
    output = await run_workflow(spec, registry, inputs, context, save_checkpoint=save)
    assert output["verified"][0]["source_quote"] == CLAIM_TEXT
    assert output["verified"][0]["source_block_ids"]
    assert output["evidence"][0]["evidence"][0]["quote"] == CLAIM_TEXT
    assert output["evidence"][0]["review_required"]
    assert output["duplicate"][0]["status"] == "library_duplicate"
    assert output["coverage"]["complete"] and output["safety"]["safe"]
    assert output["review_note"] == {"fixture": True}
    draft = output["formatted"]["drafts"][0]
    assert draft["import_eligibility"] == "blocked"
    assert "human_approval_pending" in draft["pending_reasons"]
    assert checkpoints["optional_scan"] is None
    assert len(examples) == 11
    original_calls = len(model.calls)

    async def unexpected(*_args, **_options):
        pytest.fail("A restored checkpoint was executed again")

    monkeypatch.setattr(workflow_runner, "execute_tool", unexpected)
    assert await run_workflow(spec, registry, inputs, context, checkpoints=checkpoints) == output
    assert len(model.calls) == original_calls
    _evidence("tool-examples.json", examples)
    _evidence(
        "local-compositions.json",
        {
            "pi": pi_result,
            "claim_review": output,
            "mock_provider_calls": original_calls,
            "checkpoint_steps": list(checkpoints),
            "restored_without_execution": True,
        },
    )


async def test_catalog_rejects_fabricated_pi_citation_and_invalid_tool_reference():
    registry = build_registry(include_catalog=True)
    tool = registry.get("evidence_evaluator", "1.0.0")
    result = await tool.invoke(
        {},
        {
            "claims": [{"claim_id": "fixture", "claim_text": CLAIM_TEXT}],
            "pi_sections": _inputs()["pi_sections"],
        },
        ToolContext(job_id="evidence-fixture", llm=FixtureModel(fabricated_evidence=True)),
    )
    assert result.results[0].support_status == "insufficient_evidence"
    assert result.results[0].evidence == [] and result.results[0].review_required
    spec = load_workflow(CATALOG_FIXTURES / "pi-two-tools.yaml")
    spec.steps[1].version = "9.9.9"
    with pytest.raises(WorkflowSpecError, match="pi_section_extract@9.9.9"):
        validate_workflow_definition(spec, registry)


async def test_workflow_sections_keep_provenance_without_claiming_a_cms_pi_record():
    tool = build_registry(include_catalog=True).get("evidence_evaluator", "1.0.0")
    result = await tool.invoke(
        {},
        {
            "claims": [{"claim_id": "fixture", "claim_text": CLAIM_TEXT}],
            "sections": [
                {
                    "section_id": "workflow-section",
                    "title": "Synthetic PI",
                    "content": CLAIM_TEXT,
                    "page_start": 2,
                    "page_end": 2,
                    "source_block_ids": ["p2_b1"],
                }
            ],
        },
        ToolContext(job_id="workflow-pi", llm=FixtureModel()),
    )
    (assessed,) = result.results
    (citation,) = assessed.evidence
    assert assessed.support_status == "partially_supported" and assessed.review_required
    assert citation.pi_section_id == "workflow-section" and citation.pi_document_id is None
    assert citation.page_number == 2 and citation.source_block_ids == ["p2_b1"]


def publish_fixture_workflow(
    transport,
    path: Path,
    workflow_inputs: dict,
    *,
    candidate_metadata: dict | None = None,
    candidate_tools: tuple[dict, ...] = (),
) -> dict:
    x = transport.execution
    source = path.read_text(encoding="utf-8")
    spec = yaml.safe_load(source)
    agent_id, version_id = uuid4(), uuid4()
    row = x.job()
    manifest, pinned = row["input_manifest"], row["pinned"]
    manifest["inputs"].update(workflow_inputs)
    pinned.update(
        agent_slug=spec["agent"],
        agent_version=spec["version"],
        spec_sha256=cms_document_digest(spec),
        input_manifest_sha256=cms_document_digest(manifest),
        tools={},
    )
    candidates = {(item["name"], item["version"]): item for item in candidate_tools}
    if candidate_metadata is not None:
        candidates[(candidate_metadata["name"], candidate_metadata["version"])] = candidate_metadata
    metadata = []
    for step in spec["steps"]:
        pin = (step["type"], step["tool_version"])
        meta = candidates.get(pin) or PUBLISHED[step["type"]]
        assert (meta["name"], meta["version"]) == pin
        metadata.append(meta)
        pinned["tools"][f"{meta['name']}@{meta['version']}"] = {
            key: meta[key] for key in ("version", "metadata_sha256", "uses_llm")
        }
    with connect(x.admin_dsn) as conn:
        for tool in metadata:
            conn.execute(
                """INSERT INTO agent.tool_registry(
                    name,version,description,uses_llm,timeout_seconds,
                    input_schema,output_schema,config_schema,metadata_sha256)
                    VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
                (
                    tool["name"],
                    tool["version"],
                    tool["description"],
                    tool["uses_llm"],
                    int(tool["timeout_seconds"]),
                    Jsonb(tool["input_schema"]),
                    Jsonb(tool["output_schema"]),
                    Jsonb(tool["config_schema"]),
                    tool["metadata_sha256"],
                ),
            )
        conn.execute(
            "INSERT INTO agent.agents(id,tenant_id,slug,name,created_by) VALUES(%s,%s,%s,%s,%s)",
            (agent_id, x.tenant, spec["agent"], "Synthetic PI composition", x.tenant),
        )
        conn.execute(
            """INSERT INTO agent.agent_versions(id,tenant_id,agent_id,version,status,yaml_spec,
                spec_json,spec_sha256,published_at,published_by,created_by)
                VALUES(%s,%s,%s,%s,'published',%s,%s,%s,now(),%s,%s)""",
            (
                version_id,
                x.tenant,
                agent_id,
                spec["version"],
                source,
                Jsonb(spec),
                pinned["spec_sha256"],
                x.tenant,
                x.tenant,
            ),
        )
        conn.execute(
            (
                "UPDATE agent.execution_jobs SET agent_id=%s,agent_version_id=%s,input_ma"
                "nifest=%s,pinned=%s WHERE id=%s"
            ),
            (agent_id, version_id, Jsonb(manifest), Jsonb(pinned), x.event.job_id),
        )
    return pinned


def test_shared_worker_recovers_two_canonical_checkpoints_after_actual_transport(transport):
    t, x = transport, transport.execution
    path = CATALOG_FIXTURES / "pi-two-tools.yaml"
    pinned = publish_fixture_workflow(t, path, {"granularity": "sub"})
    t.submit()
    t.run_cli(
        code="""
import os
from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.worker.__main__ import main
original = SharedPostgresJobStore.save_checkpoint
def save_and_exit(store, job, step_id, *args):
    committed = original(store, job, step_id, *args)
    if committed and step_id == "sections":
        os._exit(74)
    return committed
SharedPostgresJobStore.save_checkpoint = save_and_exit
main(["run-shared-worker", "--once"])
""",
        expected=74,
    )
    checkpoints = x.sql(
        "SELECT * FROM agent.execution_steps WHERE job_id=%s ORDER BY step_index", x.event.job_id
    )
    assert [row["tool_name"] for row in checkpoints] == ["pdf_extract", "pi_section_extract"]
    assert all(row["status"] == "COMPLETED" and row["fencing_token"] == 1 for row in checkpoints)
    pdf = PdfExtractOutput.model_validate(checkpoints[0]["output_payload"])
    pi = SectionExtractionResult.model_validate(checkpoints[1]["output_payload"])
    assert pdf.document.page_count == 2 and pi.sections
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
async def unexpected(*args, **kwargs):
    raise AssertionError("A completed catalog checkpoint was executed again")
workflow_runner.execute_tool = unexpected
main(["run-shared-worker", "--once"])
"""
    )
    done = t.assert_done()
    assert t.done_messages() == [done] and x.job()["fencing_token"] == 2
    assert x.result()[0]["result_payload"]["sections"] == pi.model_dump(mode="json")["sections"]
    _evidence(
        "shared-catalog-recovery.json",
        {
            "workflow": pinned["agent_slug"],
            "pinned_tools": pinned["tools"],
            "request": x.event.model_dump(mode="json"),
            "retry": retry.model_dump(mode="json"),
            "response": done,
            "first_process_exit": 74,
            "restored_steps": ["extract", "sections"],
            "fence": x.job()["fencing_token"],
            "import_status": x.result()[0]["import_status"],
            "result": x.result()[0]["result_payload"],
        },
    )


async def test_c06_pg_trgm_provider_enforces_scope_with_actual_restricted_role(transport):
    x = transport.execution
    other = x.tenant + 1
    x.sql(
        "INSERT INTO public.claims(id,tenant_id,claim_text,claim_type,approval_status,version) "
        "VALUES(%s,%s,%s,'efficacy','approved',1),(%s,%s,%s,'efficacy','approved',1)",
        x.tenant,
        x.tenant,
        CLAIM_TEXT,
        other,
        other,
        CLAIM_TEXT,
    )
    provider = PgTrgmClaimsProvider(lambda: connect(x.worker_dsn))
    result = await DuplicateCheckTool().invoke(
        {},
        {"claims": [{"claim_id": "fixture", "claim_text": CLAIM_TEXT, "claim_type": "efficacy"}]},
        ToolContext(job_id="fixture-pg-trgm", tenant_id=x.tenant, claims_provider=provider),
    )
    assert result.similarity_backend == "pg_trgm_plus_cms_guards"
    assert result.results[0].existing_claim_id == x.tenant
    matched = await provider.list_claims(tenant_id=x.tenant, query_texts=[CLAIM_TEXT])
    assert {row.tenant_id for row in matched} == {x.tenant}
