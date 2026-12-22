"""Deterministic Harvest acceptance through the existing canonical engine and local Worker."""

import asyncio
import json
import os
from contextlib import closing
from dataclasses import replace
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import pymupdf
import pytest
from jsonschema import Draft202012Validator

from agent_studio import bootstrap
from agent_studio.adapters.aws_clients import build_isolated_aws_client, validate_loopback_urls
from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.adapters.s3_storage import CmsS3Storage
from agent_studio.adapters.sqs_job_queue import SqsJobQueue, SqsResponseQueue
from agent_studio.application.harvest_batch import HARVEST_CANDIDATE_PINS, HarvestScope
from agent_studio.application.outbox import publish_next
from agent_studio.contracts.document import DocumentRef
from agent_studio.core.config import Settings
from agent_studio.core.exceptions import (
    RetryableError,
    ToolInputError,
    WorkflowCancelled,
    WorkflowExecutionError,
    WorkflowSpecError,
)
from agent_studio.ports.llm import LLMResponse
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import run_workflow
from agent_studio.tools.context import (
    ApprovedPiSectionRecord,
    ExistingClaimRecord,
    PiEvidenceScope,
    PiScopeInfo,
    ToolContext,
)
from agent_studio.worker.harvest_candidates import (
    FrozenHarvestProviders,
    HarvestSnapshot,
    trusted_harvest_documents,
)
from agent_studio.worker.job_worker import process_next
from agent_studio.worker.provider_binding_candidate import (
    BindingScope,
    ModelPin,
    PinnedProviderBinding,
)
from tests.test_job_pipeline import empty_pipeline_db as empty_pipeline_db
from tests.tools.catalog.test_catalog_integration import PUBLISHED, FixtureModel

YAML = Path(__file__).resolve().parents[2] / "workflows/canonical/harvest_claims_candidate.yaml"
DUPLICATE = "The synthetic product reduced scores by 25% in adults."
DOSE = "The maintenance dose is 5 mg in adults."
NEGATION = "Do not use in children."
MONITOR = "Monitor patients during induction."
TENANT = 71


class HarvestModel(FixtureModel):
    def __init__(self, *, fabricated_evidence=False, failures=0, adversarial_candidates=False):
        super().__init__(fabricated_evidence=fabricated_evidence)
        self.failures = failures
        self.adversarial_candidates = adversarial_candidates

    async def generate(self, request):
        self.calls.append(request)
        if self.failures:
            self.failures -= 1
            raise RetryableError("synthetic rate limit")
        body = json.loads(request.untrusted_data)
        if "excerpts" in body:
            claims = []
            for segment in body["excerpts"]:
                for quote, kind in (
                    (DUPLICATE, "efficacy"),
                    (DOSE, "safety"),
                    (NEGATION, "safety"),
                    (MONITOR, "safety"),
                ):
                    if quote not in segment["text"]:
                        continue
                    claim = {
                        "claim_text": quote,
                        "claim_type": kind,
                        "source_quote": quote,
                        "source_kind": "verbatim",
                        "source_block_id": segment["source_block_id"],
                    }
                    claims.append(claim)
                    if self.adversarial_candidates and quote == DOSE:
                        for bad_text in (
                            quote.replace("5 mg", "8 mg"),
                            quote.replace("5 mg", "5 ml"),
                        ):
                            claims.append(claim | {"claim_text": bad_text})
                        claims.append(
                            claim
                            | {
                                "claim_text": "A made-up treatment outcome was recorded.",
                                "source_quote": "A made-up treatment outcome was recorded.",
                            }
                        )
                    if self.adversarial_candidates and quote == NEGATION:
                        claims.append(claim | {"claim_text": "Use in children."})
            payload = {"claims": claims}
        else:
            quote = body["claim"]["claim_text"]
            if self.fabricated_evidence:
                quote = "A citation that is not part of the selected PI."
            payload = {
                "support_status": "supported",
                "evidence": [
                    {"pi_section_id": body["pi_sections"][0]["pi_section_id"], "quote": quote}
                ],
            }
        return LLMResponse(text=json.dumps(payload), parsed=payload, model="deterministic-harvest")


class ScopedPi:
    def __init__(self, *, foreign=False):
        self.foreign = foreign
        self.calls = []

    async def get_pi_sections(self, **scope):
        self.calls.append(scope)
        return PiEvidenceScope(
            scope=PiScopeInfo(
                status="resolved",
                pi_document_id=200,
                pi_version="pi-fixture-7",
                market_verified=True,
            ),
            sections=[
                ApprovedPiSectionRecord(
                    pi_document_id=200 + self.foreign,
                    pi_section_id=section,
                    pi_version="pi-fixture-7",
                    market_verified=True,
                    section_name="Fixture",
                    content=" ".join((DUPLICATE, DOSE, NEGATION, MONITOR)),
                )
                for section in (11, 12)
            ],
        )


class ScopedClaims:
    def __init__(self):
        self.calls = []

    async def list_claims(self, **scope):
        self.calls.append(scope)
        return [
            ExistingClaimRecord(
                id=201,
                tenant_id=TENANT + 1,
                brand_id=14,
                molecule_id=15,
                claim_text=DOSE,
                claim_type="safety",
            ),
            ExistingClaimRecord(
                id=202,
                tenant_id=TENANT,
                brand_id=55,
                molecule_id=15,
                claim_text=DOSE,
                claim_type="safety",
            ),
            ExistingClaimRecord(
                id=203,
                tenant_id=TENANT,
                brand_id=14,
                molecule_id=15,
                claim_text=MONITOR,
                claim_type="safety",
            ),
        ]


def _pdf(path, *pages):
    with pymupdf.open() as pdf:
        for lines in pages:
            page = pdf.new_page()
            for index, text in enumerate(lines):
                page.insert_text((45, 80 + 35 * index), text)
        pdf.save(path)


def _scope():
    return {
        "tenant_id": TENANT,
        "cms_material_id": 99,
        "cms_material_revision_id": 101,
        "brand_id": 14,
        "molecule_id": 15,
        "indication_id": 16,
        "selected_pi": {"reference_id": 200, "revision": "pi-fixture-7", "section_ids": [11]},
        "material_title": "Synthetic material",
        "metadata_field_names": ["description"],
        "linked_claim_ids": [203],
    }


@pytest.fixture
def batch(tmp_path):
    _pdf(tmp_path / "a.pdf", [DUPLICATE, DOSE, NEGATION], ["Continuation of synthetic material."])
    _pdf(tmp_path / "b.pdf", [DUPLICATE, MONITOR])
    refs = tuple(
        DocumentRef(
            document_id="99",
            object_key=name,
            version_id="101",
            sha256=sha256((tmp_path / name).read_bytes()).hexdigest(),
        )
        for name in ("a.pdf", "b.pdf")
    )
    return {"documents": [ref.model_dump(mode="json") for ref in refs], "context": _scope()}, refs


@pytest.fixture
def registry():
    return bootstrap.build_registry(include_catalog=True, include_harvest_candidate=True)


def _context(tmp_path, refs, *, model=None, pi=None, claims=None):
    return ToolContext(
        job_id="harvest-test",
        tenant_id=TENANT,
        storage=LocalStorage(tmp_path),
        llm=model or HarvestModel(),
        trusted_documents=refs,
        evidence_provider=pi or ScopedPi(),
        claims_provider=claims or ScopedClaims(),
    )


def evidence(name, data):
    if target := os.getenv("AGENT_STUDIO_HARVEST_EVIDENCE"):
        (Path(target) / name).write_text(
            json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )


def test_candidate_metadata_and_published_tools_are_pinned(registry):
    official = bootstrap.build_registry(include_catalog=True)
    pins = sorted(HARVEST_CANDIDATE_PINS)
    exports = []
    for pin in pins:
        assert not official.has(*pin)
        row = registry.describe_one(*pin)
        assert (
            not row["production_ready"]
            and row["registration_status"] == "pending_contract_approval"
        )
        exports.append(row)
    published = (
        "pdf_extract",
        "chunker",
        "claim_finder",
        "source_verifier",
        "evidence_evaluator",
        "duplicate_check",
        "coverage_validator",
        "safety_check",
        "output_formatter",
        "llm_task",
    )
    for name in published:
        row = registry.describe_one(name, PUBLISHED[name]["version"])
        assert row["metadata_sha256"] == PUBLISHED[name]["metadata_sha256"]
        exports.append(row)
    evidence("tool-registration.json", exports)


async def test_two_sources_are_grounded_scoped_and_review_only(batch, registry, tmp_path):
    inputs, refs = batch
    model = HarvestModel(failures=1, adversarial_candidates=True)
    pi, claims = ScopedPi(), ScopedClaims()
    ctx = _context(tmp_path, refs, model=model, pi=pi, claims=claims)
    out = await run_workflow(load_workflow(YAML), registry, inputs, ctx)
    assert out["complete"] and out["review_required"] and not out["import_executed"]
    assert out["overall_eligibility"] != "eligible"
    assert all(source["coverage"]["complete"] for source in out["sources"])
    assert pi.calls == [{"tenant_id": 71, "brand_id": 14, "pi_document_id": 200}]
    (library_query,) = claims.calls
    assert {k: library_query[k] for k in ("tenant_id", "brand_id", "molecule_id")} == {
        "tenant_id": 71,
        "brand_id": 14,
        "molecule_id": 15,
    }
    assert [request.untrusted_data for request in model.calls[:2]] == [
        model.calls[0].untrusted_data
    ] * 2
    sent_pi = [
        json.loads(req.untrusted_data)["pi_sections"]
        for req in model.calls
        if "pi_sections" in json.loads(req.untrusted_data)
    ]
    assert all([section["pi_section_id"] for section in payload] == [11] for payload in sent_pi)
    duplicates = {
        draft["draft"]["claimText"]: draft
        for draft in out["drafts"]
        if draft["duplicate_info"] and draft["duplicate_info"]["status"] != "none"
    }
    assert duplicates[DUPLICATE]["duplicate_info"]["status"] == "in_run_duplicate"
    assert duplicates[MONITOR]["duplicate_info"]["existing_claim_id"] == 203
    assert DOSE not in duplicates
    valid_dose = next(draft for draft in out["drafts"] if draft["draft"]["claimText"] == DOSE)
    assert valid_dose["import_eligibility"] == "pending"
    assert valid_dose["draft"]["piLinks"][0]["pi_section_id"] == 11
    schema = PUBLISHED["output_formatter"]["output_schema"]
    draft_schema = {"$defs": schema["$defs"], "$ref": "#/$defs/CreateClaimDraftPayload"}
    for draft in out["drafts"]:
        Draft202012Validator(draft_schema).validate(draft["draft"])
        source = draft["source_provenance"]
        index = source["source_index"]
        assert source["sha256"] == refs[index].sha256 and source["revision"] == "101"
        assert source["page_number"] == 1 and source["source_block_ids"]
    assert {
        draft["source_provenance"]["source_index"]
        for draft in out["drafts"]
        if draft["draft"]["claimText"] == DUPLICATE
    } == {0, 1}
    reason_codes = {
        code
        for item in out["proposals"]
        if item["verification"]
        for code in item["verification"]["reason_codes"]
    }
    assert {"quantity_or_unit_mismatch", "polarity_mismatch"} <= reason_codes
    assert any(
        "made-up" in str(item) for item in out["sources"][0]["rejected_model_candidates"]
    ) or any(
        "made-up" in item["candidate"]["claim_text"] and item["verification"]
        for item in out["proposals"]
    )
    evidence("multi-source-review.json", out)


@pytest.mark.parametrize("problem", ["missing", "checksum", "truncated", "unsafe"])
async def test_incomplete_sources_are_explicit_and_never_make_the_batch_eligible(
    batch,
    registry,
    tmp_path,
    problem,
):
    inputs, refs = batch
    spec = load_workflow(YAML)
    if problem == "missing":
        (tmp_path / "b.pdf").unlink()
    elif problem == "checksum":
        old = tmp_path / "b.pdf"
        old.unlink()
        _pdf(old, ["This is an unauthorized replacement text."])
    elif problem == "truncated":
        spec.steps[0].config["reader"]["max_pages"] = 1
    else:
        path = tmp_path / "b.pdf"
        path.unlink()
        _pdf(path, ["Contact review@example.test for a copy.", MONITOR])
        ref = refs[1].model_copy(update={"sha256": sha256(path.read_bytes()).hexdigest()})
        refs = (refs[0], ref)
        inputs["documents"][1] = ref.model_dump(mode="json")
    ctx = _context(tmp_path, refs)
    out = await run_workflow(spec, registry, inputs, ctx)
    assert not out["complete"] and out["overall_eligibility"] == "blocked"
    assert len(out["sources"]) == 2
    expected = (
        out["sources"][0]["coverage"]["truncated"]
        if problem == "truncated"
        else out["sources"][1]["source_issue"]
        == (
            "source_safety_review_required"
            if problem == "unsafe"
            else "source_unavailable_or_changed"
        )
    )
    assert expected
    if problem == "unsafe":
        assert out["sources"][1]["safety"]["flags"]
        assert all(
            MONITOR not in excerpt["text"]
            for request in ctx.llm.calls
            for excerpt in json.loads(request.untrusted_data).get("excerpts", [])
        )
    assert not out["import_executed"]
    evidence(problem + "-review.json", out)


@pytest.mark.parametrize("mode", ["fabricated", "foreign", "unselected"])
async def test_evidence_uses_only_the_selected_authorized_pi(batch, registry, tmp_path, mode):
    inputs, refs = batch
    model = HarvestModel(fabricated_evidence=mode == "fabricated")
    pi = ScopedPi(foreign=mode == "foreign")
    if mode == "unselected":
        inputs["context"]["selected_pi"]["section_ids"] = [13]
    ctx = _context(tmp_path, refs, model=model, pi=pi)
    result = await run_workflow(load_workflow(YAML), registry, inputs, ctx)
    assert len(pi.calls) == 1
    if mode == "fabricated":
        for assessment in result["evidence"]["results"]:
            assert not assessment["evidence"]
            assert assessment["support_status"] == "insufficient_evidence"
    else:
        assert result["pi_issue"] == "selected_pi_sections_unavailable_or_unverified"
        assert all(
            "pi_sections" not in json.loads(request.untrusted_data) for request in model.calls
        )
    assert result["overall_eligibility"] == "blocked" and result["review_required"]


@pytest.mark.parametrize("mode", ["missing_scope", "omitted_doc", "foreign_tenant"])
async def test_incomplete_or_foreign_request_is_rejected_before_tool_use(
    batch,
    registry,
    tmp_path,
    mode,
):
    inputs, refs = batch
    if mode == "missing_scope":
        inputs.pop("context")
    elif mode == "omitted_doc":
        inputs["documents"].pop()
    else:
        inputs["context"]["tenant_id"] = TENANT + 1
    ctx = _context(tmp_path, refs)
    with pytest.raises(
        (WorkflowExecutionError, WorkflowSpecError), match="missing|ToolInputError"
    ) as rejected:
        await run_workflow(load_workflow(YAML), registry, inputs, ctx)
    if mode != "missing_scope":
        assert isinstance(rejected.value.__cause__, ToolInputError)
        assert "authorized attachment set" in str(rejected.value.__cause__)
    assert ctx.llm.calls == []


async def test_cooperative_cancellation_stops_before_the_next_attachment(
    batch,
    registry,
    tmp_path,
    monkeypatch,
):
    inputs, refs = batch
    storage = LocalStorage(tmp_path)
    calls = []
    original = storage.read_document

    async def read(ref):
        calls.append(ref)
        return await original(ref)

    async def cancel():
        if calls:
            raise WorkflowCancelled("synthetic durable request at a boundary")

    monkeypatch.setattr(storage, "read_document", read)
    ctx = replace(_context(tmp_path, refs), storage=storage, cancellation_check=cancel)
    with pytest.raises(WorkflowCancelled):
        await run_workflow(load_workflow(YAML), registry, inputs, ctx)
    assert calls == [refs[0]] and ctx.llm.calls == []


@pytest.mark.skipif(
    not (
        os.getenv("AGENT_STUDIO_TEST_DATABASE_URL")
        and os.getenv("AGENT_STUDIO_TEST_SQS_ENDPOINT_URL")
    ),
    reason="requires existing isolated PostgreSQL and Moto regression fixtures",
)
async def test_local_worker_recovers_batch_with_immutable_sources_and_one_completion(
    batch,
    registry,
    tmp_path,
    monkeypatch,
    empty_pipeline_db,
):
    _, conn = empty_pipeline_db
    endpoint = os.environ["AGENT_STUDIO_TEST_SQS_ENDPOINT_URL"]
    inputs, refs = batch
    token = uuid4().hex
    source_bucket, artifact_bucket = ("harvest-source-" + token, "harvest-artifacts-" + token)
    with (
        closing(build_isolated_aws_client("s3", endpoint, "us-east-1")) as s3,
        closing(build_isolated_aws_client("sqs", endpoint, "us-east-1")) as sqs,
    ):
        s3.create_bucket(Bucket=source_bucket)
        s3.put_bucket_versioning(
            Bucket=source_bucket, VersioningConfiguration={"Status": "Enabled"}
        )
        requests = sqs.create_queue(QueueName="harvest-requests-" + token)["QueueUrl"]
        responses = sqs.create_queue(QueueName="harvest-responses-" + token)["QueueUrl"]
        validate_loopback_urls(endpoint, requests, responses)
        versions = []
        frozen = []
        manifest_refs = []
        for index, ref in enumerate(refs, 1):
            data = (tmp_path / ref.object_key).read_bytes()
            key = f"documents/{TENANT}/{ref.object_key}"
            version = s3.put_object(Bucket=source_bucket, Key=key, Body=data)["VersionId"]
            newer = s3.put_object(Bucket=source_bucket, Key=key, Body=b"replacement")["VersionId"]
            versions.append((version, newer))
            frozen.append(ref.model_copy(update={"object_key": key}))
            manifest_refs.append(
                {
                    "kind": "cms_asset",
                    "source_index": index - 1,
                    "asset_id": index,
                    "document_id": 99,
                    "document_version_id": 101,
                    "storage": {
                        "bucket": source_bucket,
                        "region": "us-east-1",
                        "object_key": key,
                        "s3_version_id": version,
                        "sha256": ref.sha256,
                        "size_bytes": len(data),
                    },
                }
            )
        inputs["documents"] = [ref.model_dump(mode="json") for ref in frozen]
        scope = HarvestScope.model_validate(inputs["context"])
        inputs["context"] = scope.model_dump(mode="json")
        manifest = {
            "inputs": inputs,
            "references": manifest_refs,
            "document_id": scope.cms_material_id,
            "document_version_id": scope.cms_material_revision_id,
            "brand_id": scope.brand_id,
        }
        settings = Settings(env="local", sqs_response_queue_url=responses)
        store = bootstrap.build_job_store(settings)
        spec = load_workflow(YAML)
        job = store.submit(spec.id, spec.version, inputs)
        storage = CmsS3Storage(
            s3,
            tenant_id=TENANT,
            job_id=job.job_id,
            manifest=manifest,
            source_bucket=source_bucket,
            source_prefixes=(f"documents/{TENANT}/",),
            artifact_bucket=artifact_bucket,
            artifact_prefix="artifacts/",
            max_input_bytes=1000000,
            max_artifact_bytes=1000000,
        )
        model = HarvestModel()
        pinned = ModelPin(uuid4(), TENANT, "default-large", 1, "fixture", "deterministic", 8192)
        binding_scope = BindingScope(TENANT, job.job_id, uuid4())
        binding = PinnedProviderBinding(
            binding_scope,
            {pinned.alias: pinned},
            {},
            {pinned.row_id: pinned},
            {},
            {(TENANT, pinned.provider, pinned.model_id): model},
        )
        pi = await ScopedPi().get_pi_sections()
        pi.sections = [section for section in pi.sections if section.pi_section_id == 11]
        claims = await ScopedClaims().list_claims()
        snapshots = FrozenHarvestProviders(
            HarvestSnapshot(
                tenant_id=TENANT,
                brand_id=scope.brand_id,
                molecule_id=scope.molecule_id,
                claims=[claim for claim in claims if claim.id == 203],
                evidence=pi,
            ),
            scope,
            max_bytes=100_000,
        )
        ctx = ToolContext(
            job_id=job.job_id,
            tenant_id=TENANT,
            llm=binding,
            storage=storage,
            trusted_documents=trusted_harvest_documents(manifest, frozen, scope),
            claims_provider=snapshots,
            evidence_provider=snapshots,
        )
        monkeypatch.setattr(bootstrap, "build_registry", lambda **_: registry)
        monkeypatch.setattr(
            bootstrap,
            "build_context",
            lambda _settings, execution_id: replace(
                ctx, execution_id=execution_id, job_id=execution_id
            ),
        )
        reader_calls = []
        get_original = storage.read_document

        async def track(ref):
            reader_calls.append(ref)
            return await get_original(ref)

        monkeypatch.setattr(storage, "read_document", track)

        def build_runner():
            return bootstrap.build_yaml_job_runner(settings, [spec], store)

        queue, response = SqsJobQueue(sqs, requests), SqsResponseQueue(sqs, responses)
        original_save = store.save_checkpoint
        checkpoint_rows = (
            "SELECT step_id,output FROM agent.step_checkpoints WHERE job_id=%s ORDER BY step_id"
        )

        def interrupt_after_ground(current, digest, step_id, output):
            written = original_save(current, digest, step_id, output)
            if written and step_id == "ground":
                raise asyncio.CancelledError
            return written

        try:
            monkeypatch.setattr(store, "save_checkpoint", interrupt_after_ground)
            assert await publish_next(store, queue)
            with pytest.raises(asyncio.CancelledError):
                await process_next(store, queue, build_runner())
            snapshots = conn.execute(checkpoint_rows, (job.job_id,)).fetchall()
            assert [step for step, _ in snapshots] == ["ground", "read"]
            assert store.get(job.job_id).result is None and reader_calls == frozen
            calls_before = len(model.calls)
            conn.execute(
                "UPDATE agent.jobs SET lease_expires_at=clock_timestamp() WHERE job_id=%s",
                (job.job_id,),
            )
            conn.commit()
            assert len(store.recover_expired()) == 1
            monkeypatch.setattr(store, "save_checkpoint", original_save)
            assert await publish_next(store, queue)
            assert await process_next(store, queue, build_runner())
            saved = store.get(job.job_id)
            assert saved.status == "completed" and saved.attempts == 2 and reader_calls == frozen
            assert all(
                "pi_sections" in json.loads(request.untrusted_data)
                for request in model.calls[calls_before:]
            )
            unchanged = [
                row
                for row in conn.execute(checkpoint_rows, (job.job_id,)).fetchall()
                if row[0] in {"ground", "read"}
            ]
            assert unchanged == snapshots
            await queue.publish(job.job_id)
            assert await process_next(store, queue, build_runner())
            assert store.get(job.job_id) == saved
            assert conn.execute(
                "SELECT count(*) FROM agent.outbox WHERE job_id=%s AND destination='response'",
                (job.job_id,),
            ).fetchone() == (1,)
            assert await publish_next(store, queue, responses=response)
            messages = sqs.receive_message(QueueUrl=responses, MaxNumberOfMessages=10).get(
                "Messages", []
            )
            assert len(messages) == 1 and json.loads(messages[0]["Body"])["job_id"] == job.job_id
            output = saved.result["output"]
            assert output["complete"] and not output["import_executed"]
            evidence(
                "local-worker-recovery.json",
                {
                    "job_id": job.job_id,
                    "completion": json.loads(messages[0]["Body"]),
                    "source_version_pairs": versions,
                    "source_reads": len(reader_calls),
                    "restored_checkpoints": [step for step, _ in snapshots],
                    "local_workflow": {"id": spec.id, "version": spec.version},
                    "attempts": saved.attempts,
                    "completion_events": len(messages),
                    "total_drafts": len(output["drafts"]),
                    "import_executed": output["import_executed"],
                },
            )
            evidence("local-worker-result.json", output)
        finally:
            conn.rollback()
            conn.execute("DELETE FROM agent.jobs WHERE job_id=%s", (job.job_id,))
            conn.commit()
