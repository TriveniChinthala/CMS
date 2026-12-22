import json
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import pytest
from pydantic import ValidationError

from agent_studio.adapters.aws_clients import regular_queue_arn
from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.bootstrap import build_registry
from agent_studio.core.config import SharedWorkerSettings
from agent_studio.core.exceptions import AgentStudioError, ToolConfigError
from agent_studio.ports.llm import LLMRequest, LLMResponse
from agent_studio.worker.cms_completion_candidate import CmsCompletionCandidate
from agent_studio.worker.provider_binding_candidate import ModelPin, PromptPin
from agent_studio.worker.shared_service import _verify_regular_cloud, regular_tool_pins, shared_registry
from agent_studio.worker import __main__ as worker_cli, shared_service
from agent_studio.worker.result_persistence_candidate import RegularValidatedPiResultStore


def settings(**changes):
    base = dict(
        regular_enabled=True, regular_tenant_id=2, regular_new_jobs_since=datetime.now(timezone.utc),
        database_url="postgresql://worker@cms-db.test:5432/cms?sslmode=verify-full", aws_account_id="123456789012",
        request_queue_url="https://sqs.us-east-1.amazonaws.com/123456789012/requests",
        response_queue_url="https://sqs.us-east-1.amazonaws.com/123456789012/responses",
        aws_region="us-east-1", source_bucket="cms-source", artifact_bucket="cms-artifacts",
        source_prefix_templates=("documents/{tenant}/", "{tenant}/agent-pi-sources/"),
    )
    return SharedWorkerSettings(_env_file=None, **(base | changes))


def test_regular_settings_and_registry_respect_existing_approval_boundaries():
    with pytest.raises(ValidationError):
        settings(isolated_human_approval=True)
    with pytest.raises(ValidationError):
        settings(aws_endpoint_url="http://127.0.0.1:5000")
    with pytest.raises(AgentStudioError):
        regular_queue_arn(settings().request_queue_url, "us-east-1", "123456789013")
    with pytest.raises(ValueError):
        SharedPostgresJobStore("postgresql://worker@localhost:5432/cms", "regular", regular_tenant=2,
                               regular_new_jobs_since=datetime.now(timezone.utc))
    cms_assets = Path(__file__).resolve().parents[2] / "CMS/backend/src/assets/agent-studio"
    if not cms_assets.is_dir():
        pytest.skip("Cross-workspace CMS tool definitions are not present")
    frozen = {f"{t['name']}@{t['version']}": t["metadata_sha256"]
              for t in json.loads((cms_assets / "tool_registry_seed.json").read_bytes())}
    pins = regular_tool_pins(settings())
    assert "pdf_extract@2.0.0" in pins and "pi_section_extract@2.0.0" not in pins
    regular_pi = regular_tool_pins(settings(regular_review_only_pi_approved=True))
    assert regular_pi["pi_section_extract@2.0.0"] == frozen["pi_section_extract@2.0.0"]
    for pin, digest in regular_pi.items():
        assert digest == frozen[pin]
    regular = shared_registry(settings(regular_review_only_pi_approved=True))
    assert not regular.has("pi_result_validator") and not regular.has("harvest_read_documents")
    assert not regular.has("human_approval") and not regular.has("llm_task")
    assert not regular.has("database_writer")
    candidates = json.loads((cms_assets / "tool_registry_local_candidates.json").read_bytes())
    fixture_catalog = build_registry(include_catalog=True, include_pi_validation_candidate=True,
                                     include_harvest_candidate=True, include_human_approval_candidate=True,
                                     include_rich_pi_candidate=True,
                                     include_pi_writer_candidate=True,
                                     include_harvest_writer_candidate=True)
    assert len(candidates) == 9
    assert any(row["name"] == "database_writer" and row["version"] == "1.0.0" for row in candidates)
    for row in candidates:
        assert fixture_catalog.describe_one(row["name"], row["version"])["metadata_sha256"] == row["metadata_sha256"]


def test_regular_cloud_preflight_checks_queue_identity_redrive_and_bucket_versions_without_network():
    profile = settings()

    class Queues:
        def get_queue_attributes(self, *, QueueUrl, AttributeNames):
            return {"Attributes": {"QueueArn": regular_queue_arn(QueueUrl, profile.aws_region, profile.aws_account_id),
                                   "RedrivePolicy": '{"deadLetterTargetArn":"arn:aws:sqs:us-east-1:123456789012:dead","maxReceiveCount":6}'}}

    class Buckets:
        def get_bucket_versioning(self, *, Bucket, ExpectedBucketOwner):
            assert ExpectedBucketOwner == profile.aws_account_id
            return {"Status": "Enabled" if Bucket == profile.source_bucket else self.artifacts_status}

        artifacts_status = "Enabled"

    storage = Buckets()
    _verify_regular_cloud(profile, Queues(), storage)
    storage.artifacts_status = "Suspended"
    with pytest.raises(AgentStudioError, match="versioning"):
        _verify_regular_cloud(profile, Queues(), storage)


def test_database_only_preflight_reuses_restricted_login_and_pin_checks_without_cloud(monkeypatch, capsys, tmp_path):
    monkeypatch.chdir(tmp_path)
    for key in ("AGENT_STUDIO_SHARED_REQUEST_QUEUE_URL", "AGENT_STUDIO_SHARED_RESPONSE_QUEUE_URL",
                "AGENT_STUDIO_SHARED_AWS_REGION", "AGENT_STUDIO_SHARED_SOURCE_BUCKET"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("AGENT_STUDIO_SHARED_DATABASE_URL", "postgresql://worker@cms-db.test:5432/cms?sslmode=verify-full")
    monkeypatch.setenv("AGENT_STUDIO_SHARED_REGULAR_TENANT_ID", "2")
    monkeypatch.setenv("AGENT_STUDIO_SHARED_REGULAR_NEW_JOBS_SINCE", "2026-12-15T12:30:00Z")
    seen = []

    class Store:
        def __init__(self, dsn, worker_id, *, regular_tenant, regular_new_jobs_since):
            assert dsn.endswith("sslmode=verify-full") and regular_tenant == 2
            assert regular_new_jobs_since.tzinfo is not None

        def verify_restricted_runtime(self):
            seen.append("identity")

        def verify_tool_pins(self, pins):
            seen.append("pdf_extract@2.0.0" in pins)

    def unexpected_cloud(*args, **kwargs):
        pytest.fail("Database preflight must not construct an AWS client")

    monkeypatch.setattr(shared_service, "SharedPostgresJobStore", Store)
    monkeypatch.setattr(shared_service, "build_regular_aws_client", unexpected_cloud)
    worker_cli.main(["check-regular-database"])
    assert seen == ["identity", True]
    assert json.loads(capsys.readouterr().out)["status"] == "database_preflight_passed"


def test_validated_pi_release_only_marks_validator_business_outputs_for_import(monkeypatch):
    row = {"feature_key": "pi_extraction", "trigger_type": "manual", "tools": {"pi_result_validator@1.0.0": {}}}

    class Database:
        def execute(self, *_):
            return self

        def fetchone(self):
            return row

    seen = []
    monkeypatch.setattr(RegularValidatedPiResultStore, "_persist_checksummed", lambda *args, importable: seen.append(importable))
    result = {"overall_eligibility": "pending", "pi_validation": {"validated": True, "review_required": True}}
    for change in ({}, {"trigger_type": "test"}, {"trigger_type": "manual", "tools": {}}, {"feature_key": "harvest_claims"}):
        row.update(change)
        RegularValidatedPiResultStore._result(Database(), 2, uuid4(), "COMPLETED", result)
    assert seen == [True, False, False, False]


@pytest.mark.asyncio
async def test_completion_candidate_preserves_exact_pins_and_reported_usage():
    model = ModelPin(uuid4(), 2, "advanced", 3, "anthropic", "pinned-id", 400)
    prompt = PromptPin(uuid4(), 2, "extract", 7, "a" * 64)
    seen = []

    async def deterministic(intent):
        seen.append(intent)
        return LLMResponse(text="ok", model="pinned-id", input_tokens=10, output_tokens=6, parsed={"ok": True})

    llm = CmsCompletionCandidate(tenant_id=2, job_id=uuid4(), agent_version_id=uuid4(), lease_token=uuid4(),
                                 fencing_token=1, step_id="extract", models={"advanced": model},
                                 prompts={"extract": prompt}, complete=deterministic)
    input_ = LLMRequest(model_alias="advanced", prompt_ref="extract", max_tokens=100, instructions="Extract",
                        untrusted_data="PDF data", output_schema={"type": "object"})
    reply = await llm.generate(input_)
    assert (reply.input_tokens, reply.output_tokens, reply.parsed) == (10, 6, {"ok": True})
    assert seen[0].model == model and seen[0].prompt == prompt and seen[0].request.untrusted_data == "PDF data"
    with pytest.raises(ToolConfigError):
        await llm.generate(input_.model_copy(update={"max_tokens": 401}))
    with pytest.raises(ToolConfigError):
        await llm.generate(input_.model_copy(update={"prompt_ref": "another-tenant-prompt"}))
    assert len(seen) == 1
