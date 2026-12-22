import asyncio
import json
import os
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from dataclasses import dataclass, replace
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import pytest
import yaml
from psycopg import connect, errors
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from agent_studio.adapters import shared_postgres_job_store
from agent_studio.adapters.local_storage import LocalStorage
from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.shared_worker import SharedEvent
from agent_studio.core.config import WorkerRetryPolicy
from agent_studio.core.exceptions import RetryableError
from agent_studio.core.logging import JsonFormatter
from agent_studio.tools.document.pdf_extraction.canonical_v2_models import PdfExtractOutput
from agent_studio.worker.shared_execution import (
    SharedDelivery,
    build_shared_job_runner,
    cms_document_digest,
    process_shared_next,
)

FIXTURE = Path(__file__).parent / "fixtures" / "pi_extraction.pdf"
PDF_PIN = "aa0de7ac59ec90be5ae47fa4474ecbb21f159cf9af68257977cfed57f6ad597d"


def test_shared_store_accepts_the_cms_preflight_test_database_name():
    local = "postgresql://restricted_worker@127.0.0.1:5416/cms_agent_int001b_test"
    SharedPostgresJobStore(local, "isolated", isolated_test=True)

    with pytest.raises(ValueError, match="isolated loopback"):
        SharedPostgresJobStore(local, "isolated")
    for prohibited in (
        local.replace("127.0.0.1", "192.0.2.1"),
        local.replace("cms_agent_int001b_test", "cms_agent_production"),
        local.replace("cms_agent_int001b_test", "cms_agent_test_archive"),
    ):
        with pytest.raises(ValueError, match="isolated loopback"):
            SharedPostgresJobStore(prohibited, "isolated", isolated_test=True)


class ControlledQueue:
    def __init__(self, *bodies):
        self.deliveries = [SharedDelivery(body, str(uuid4())) for body in bodies]
        self.acks = []

    async def receive(self):
        return self.deliveries.pop(0) if self.deliveries else None

    async def acknowledge(self, delivery):
        self.acks.append(delivery)


class CountingStorage(LocalStorage):
    reads = 0

    async def read_document(self, ref):
        self.reads += 1
        return await super().read_document(ref)


@dataclass
class Execution:
    admin_dsn: str
    worker_dsn: str
    tenant: int
    agent: object
    version: object
    event: SharedEvent
    store: SharedPostgresJobStore
    storage: CountingStorage
    run: object
    spec: dict

    def sql(self, query, *values):
        with connect(self.admin_dsn, row_factory=dict_row) as conn:
            result = conn.execute(query, values)
            return result.fetchall() if result.description is not None else []

    def job(self):
        return self.sql("SELECT * FROM agent.execution_jobs WHERE id=%s", self.event.job_id)[0]

    def result(self):
        return self.sql("SELECT * FROM agent.execution_results WHERE job_id=%s", self.event.job_id)

    def events(self, kind):
        return self.sql(
            "SELECT * FROM agent.outbox_events WHERE job_id=%s AND event_type=%s "
            "ORDER BY created_at,id",
            self.event.job_id,
            kind,
        )

    def expire(self):
        self.sql(
            "UPDATE agent.execution_jobs "
            "SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=%s",
            self.event.job_id,
        )


def _build_execution(tmp_path):
    admin_dsn = os.environ.get("AGENT_STUDIO_SHARED_TEST_ADMIN_DSN")
    worker_dsn = os.environ.get("AGENT_STUDIO_SHARED_TEST_WORKER_DSN")
    handoff = os.environ.get("AGENT_STUDIO_SHARED_TEST_HANDOFF")
    if not all((admin_dsn, worker_dsn, handoff)):
        pytest.skip("Requires separately provisioned AS-013A loopback PostgreSQL and CMS fixture")
    store = SharedPostgresJobStore(worker_dsn, "test-worker", isolated_test=True)
    admin = conninfo_to_dict(admin_dsn)
    worker = conninfo_to_dict(worker_dsn)
    assert admin.keys() <= {"host", "port", "user", "dbname"}
    assert admin["user"] == "as013a_admin" and worker["user"] == "as013a_worker"
    assert all(admin[k] == worker[k] for k in ("host", "port", "dbname"))
    registry = build_registry(include_transport_pdf_v2=True)
    storage = CountingStorage(tmp_path)
    handoff = Path(handoff)
    spec_yaml = (handoff / "backend/integration-fixtures/pdf-reader-smoke.yaml").read_text(
        encoding="utf-8-sig"
    )
    spec = yaml.safe_load(spec_yaml)
    seed = json.loads(
        (handoff / "backend/src/assets/agent-studio/tool_registry_seed.json").read_text(
            encoding="utf-8-sig"
        )
    )
    metadata = next(
        row for row in seed if (row["name"], row["version"]) == ("pdf_extract", "2.0.0")
    )
    assert metadata["metadata_sha256"] == PDF_PIN
    assert registry.describe_one("pdf_extract", "2.0.0")["metadata_sha256"] == PDF_PIN
    tenant = uuid4().int % 2_000_000_000 + 1
    agent, version, event_id, job_id = (uuid4() for _ in range(4))
    event = SharedEvent(event_id=event_id, job_id=job_id, type="start")
    data = FIXTURE.read_bytes()
    fixture_key = "documents/pi_extraction.pdf"
    (tmp_path / fixture_key).parent.mkdir()
    (tmp_path / fixture_key).write_bytes(data)
    manifest = {
        "inputs": {
            "file": {
                "document_id": str(tenant),
                "object_key": fixture_key,
                "version_id": str(tenant),
                "sha256": sha256(data).hexdigest(),
            }
        },
        "references": [
            {
                "kind": "cms_asset",
                "asset_id": tenant,
                "document_id": tenant,
                "document_version_id": tenant,
                "asset_version": 1,
                "storage_provider": "s3",
                "storage": {"bucket": "isolated-fixture", "object_key": fixture_key},
            }
        ],
        "document_id": tenant,
        "document_version_id": tenant,
        "brand_id": None,
    }
    pinned = {
        "agent_slug": spec["agent"],
        "agent_version": spec["version"],
        "spec_sha256": cms_document_digest(spec),
        "input_manifest_sha256": cms_document_digest(manifest),
        "document_version_id": tenant,
        "models": {},
        "prompts": {},
        "tools": {
            "pdf_extract@2.0.0": {"version": "2.0.0", "metadata_sha256": PDF_PIN, "uses_llm": False}
        },
    }
    with connect(admin_dsn, hostaddr="127.0.0.1") as conn:
        conn.execute("INSERT INTO public.tenants VALUES (%s)", (tenant,))
        conn.execute("INSERT INTO public.users VALUES (%s)", (tenant,))
        conn.execute("INSERT INTO public.documents VALUES (%s)", (tenant,))
        conn.execute("INSERT INTO public.document_versions VALUES (%s)", (tenant,))
        conn.execute(
            """INSERT INTO agent.tool_registry(name,version,description,uses_llm,timeout_seconds,
                input_schema,output_schema,config_schema,metadata_sha256)
                VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (name,version) DO NOTHING""",
            (
                metadata["name"],
                metadata["version"],
                metadata["description"],
                metadata["uses_llm"],
                metadata["timeout_seconds"],
                Jsonb(metadata["input_schema"]),
                Jsonb(metadata["output_schema"]),
                Jsonb(metadata["config_schema"]),
                PDF_PIN,
            ),
        )
        conn.execute(
            "INSERT INTO agent.agents(id,tenant_id,slug,name,created_by) VALUES(%s,%s,%s,%s,%s)",
            (agent, tenant, spec["agent"], "Isolated PDF smoke", tenant),
        )
        conn.execute(
            """INSERT INTO agent.agent_versions(id,tenant_id,agent_id,version,status,yaml_spec,
                spec_json,spec_sha256,published_at,published_by,created_by)
                VALUES(%s,%s,%s,1,'published',%s,%s,%s,now(),%s,%s)""",
            (version, tenant, agent, spec_yaml, Jsonb(spec), pinned["spec_sha256"], tenant, tenant),
        )
        conn.execute(
            """INSERT INTO agent.execution_jobs(id,tenant_id,agent_id,agent_version_id,feature_key,
                idempotency_key,triggered_by,document_id,document_version_id,input_manifest,pinned,trigger_type)
                VALUES(%s,%s,%s,%s,'pdf_reader_smoke',%s,%s,%s,%s,%s,%s,'manual')""",
            (
                job_id,
                tenant,
                agent,
                version,
                str(job_id),
                tenant,
                tenant,
                tenant,
                Jsonb(manifest),
                Jsonb(pinned),
            ),
        )
        conn.execute(
            """INSERT INTO agent.outbox_events(id,tenant_id,job_id,event_type,payload)
                VALUES(%s,%s,%s,'start',%s)""",
            (event_id, tenant, job_id, Jsonb(event.model_dump(mode="json"))),
        )
    return Execution(
        admin_dsn,
        worker_dsn,
        tenant,
        agent,
        version,
        event,
        store,
        storage,
        build_shared_job_runner(store, registry, storage),
        spec,
    )


def _fixture_execution(path, request):
    execution = _build_execution(path)

    def cleanup():
        with connect(execution.admin_dsn, hostaddr="127.0.0.1") as conn:
            # Delete only fixture-owned execution data. Published version rows are immutable.
            for table in ("execution_jobs", "processed_events"):
                conn.execute(f"DELETE FROM agent.{table} WHERE tenant_id=%s", (execution.tenant,))

    request.addfinalizer(cleanup)
    return execution


@pytest.fixture
def execution(tmp_path, request):
    return _fixture_execution(tmp_path, request)


@pytest.fixture
def execution_factory(tmp_path, request):
    def build():
        path = tmp_path / str(uuid4())
        path.mkdir()
        return _fixture_execution(path, request)

    return build


def test_concurrent_jobs_share_sweep_connection_without_leaking_tenant_scope(
    execution_factory, monkeypatch, caplog
):
    a = execution_factory()
    b = execution_factory()
    sibling = SharedEvent(event_id=uuid4(), job_id=uuid4(), type="start")
    a.sql(
        """INSERT INTO agent.execution_jobs(id,tenant_id,agent_id,agent_version_id,feature_key,
            idempotency_key,triggered_by,document_id,document_version_id,input_manifest,pinned,trigger_type)
            SELECT %s,tenant_id,agent_id,agent_version_id,feature_key,%s,triggered_by,document_id,
                document_version_id,input_manifest,pinned,trigger_type
            FROM agent.execution_jobs WHERE id=%s""",
        sibling.job_id,
        str(sibling.job_id),
        a.event.job_id,
    )
    a.sql(
        """INSERT INTO agent.outbox_events(id,tenant_id,job_id,event_type,payload)
            VALUES(%s,%s,%s,'start',%s)""",
        sibling.event_id,
        a.tenant,
        sibling.job_id,
        Jsonb(sibling.model_dump(mode="json")),
    )
    jobs = (a, replace(a, event=sibling), b)
    deliveries = [x.event for x in jobs] * 2
    workers = [
        SharedPostgresJobStore(a.worker_dsn, f"contender-{i}", isolated_test=True) for i in range(2)
    ]
    with ThreadPoolExecutor(max_workers=2) as pool:
        claims = list(
            pool.map(
                lambda pair: workers[pair[0] % 2].claim_event(pair[1], 30), enumerate(deliveries)
            )
        )
    owned = {claim.job.job_id: claim.job for claim in claims if claim.job is not None}
    assert sum(claim.job is not None for claim in claims) == len(jobs)
    assert all(claim.acknowledge for claim in claims)
    for x in jobs:
        owner = owned[str(x.event.job_id)]
        assert owner.tenant_id == x.tenant and owner.fencing_token == 1
        x.expire()
        assert not x.store.complete(owner, {"stale": True})

    real_connect = shared_postgres_job_store.connect
    connections = []

    def counted_connect(*args, **kwargs):
        connection = real_connect(*args, **kwargs)
        connections.append(connection)
        return connection

    monkeypatch.setattr(shared_postgres_job_store, "connect", counted_connect)
    with caplog.at_level("INFO"):
        assert a.store.recover_expired() >= len(jobs)
    assert len(connections) == 1 and connections[0].closed
    assert all(x.job()["status"] == "QUEUED" for x in jobs)
    with a.store._connection() as connection:
        for x in (a, b):
            with a.store._transaction(x.tenant, connection=connection) as conn:
                visible = conn.execute("SELECT tenant_id FROM agent.execution_jobs").fetchall()
                assert visible and {row["tenant_id"] for row in visible} == {x.tenant}
            with a.store._transaction(connection=connection) as conn:
                assert conn.execute("SELECT tenant_id FROM agent.execution_jobs").fetchall() == []
    for x in jobs:
        event = SharedEvent.model_validate(x.events("start")[-1]["payload"])
        new_claim = x.store.claim_event(event, 30).job
        assert new_claim is not None and new_claim.fencing_token == 2
        assert not x.store.schedule_retry(owned[str(x.event.job_id)], 0)
        assert any(
            getattr(record, "fields", {}).get("job_id") == x.event.job_id
            and record.fields["reason"] == "lease_expired"
            for record in caplog.records
        )


@pytest.mark.parametrize(
    "boundary", ["before_tool", "during_tool", "before_result", "after_result"]
)
def test_interruption_boundaries_preserve_authoritative_state(
    execution, boundary, monkeypatch, caplog
):
    x = execution
    complete = x.store.complete
    read = x.storage.read_document
    reads_started = []

    async def run(job):
        if boundary == "before_tool":
            raise asyncio.CancelledError
        return await x.run(job)

    async def read_interrupted(ref):
        reads_started.append(ref.document_id)
        if boundary == "during_tool":
            raise asyncio.CancelledError
        return await read(ref)

    def complete_interrupted(job, result):
        if boundary == "after_result":
            assert complete(job, result)
        raise asyncio.CancelledError

    with monkeypatch.context() as patch, caplog.at_level("INFO"):
        patch.setattr(x.storage, "read_document", read_interrupted)
        patch.setattr(x.store, "complete", complete_interrupted)
        queue = ControlledQueue(x.event.model_dump_json())
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(process_shared_next(x.store, queue, run))
        assert len(queue.acks) == 1

    checkpointed = boundary in {"before_result", "after_result"}
    assert len(reads_started) == (boundary != "before_tool")
    assert x.storage.reads == checkpointed
    checkpoints = x.sql("SELECT * FROM agent.execution_steps WHERE job_id=%s", x.event.job_id)
    assert len(checkpoints) == checkpointed
    if boundary == "after_result":
        assert x.job()["status"] == "COMPLETING"
        assert len(x.result()) == 1
        assert x.events("done")[0]["status"] == "PENDING"
    else:
        assert x.job()["status"] == "RUNNING" and not x.result() and not x.events("done")
        x.expire()
        assert x.store.recover_expired() >= 1
        event = SharedEvent.model_validate(x.events("start")[-1]["payload"])
        queue = ControlledQueue(event.model_dump_json())
        assert asyncio.run(process_shared_next(x.store, queue, x.run))
        assert x.job()["fencing_token"] == 2
    assert x.storage.reads == 1
    assert x.job()["status"] == "COMPLETING"
    assert x.job()["finalized_at"] is None and len(x.result()) == 1
    (response,) = x.events("done")
    delivered = []
    with caplog.at_level("INFO"):
        while x.store.publish_response(delivered.append):
            if delivered[-1].event_id == response["id"]:
                break
    assert sum(event.event_id == response["id"] for event in delivered) == 1
    assert x.events("done")[0]["status"] == "DISPATCHED"
    (record,) = [
        record
        for record in caplog.records
        if getattr(record, "fields", {}).get("event_id") == response["id"]
    ]
    assert record.fields["job_id"] == x.event.job_id and record.fields["tenant_id"] == x.tenant


def test_worker_retry_logs_correlate_without_sensitive_payloads(execution, caplog):
    x = execution
    private_value = "test-only-private-prompt-and-document-text"

    async def fail_with_private_message(job):
        raise RetryableError(private_value)

    queue = ControlledQueue(x.event.model_dump_json())
    with caplog.at_level("INFO"):
        assert asyncio.run(process_shared_next(x.store, queue, fail_with_private_message))
    (record,) = [
        record
        for record in caplog.records
        if getattr(record, "fields", {}).get("event") == "job.retry_scheduled"
    ]
    encoded = JsonFormatter().format(record)
    assert private_value not in encoded
    data = json.loads(encoded)
    assert data["job_id"] == str(x.event.job_id) and data["tenant_id"] == x.tenant
    assert data["workflow_version"] == x.spec["version"]
    assert data["attempt"] == data["fencing_token"] == 1
    assert data["duration_seconds"] >= 0 and data["error_type"] == "RetryableError"


def test_pdf_v2_executes_and_cms_owns_finalization(execution):
    x = execution
    queue = ControlledQueue(x.event.model_dump_json(), x.event.model_dump_json())
    assert asyncio.run(process_shared_next(x.store, queue, x.run))
    assert asyncio.run(process_shared_next(x.store, queue, x.run))
    assert len(queue.acks) == 2 and x.storage.reads == 1
    assert x.job()["status"] == "COMPLETING" and x.job()["finalized_at"] is None
    (result,) = x.result()
    (checkpoint,) = x.sql("SELECT * FROM agent.execution_steps WHERE job_id=%s", x.event.job_id)
    output = PdfExtractOutput.model_validate(checkpoint["output_payload"])
    assert set(result["result_payload"]) == {"document", "layout"}
    assert result["result_payload"] == output.model_dump(
        mode="json", include={"document", "layout"}
    )
    assert output.document.page_count > 0
    assert any(
        block.text.strip() and block.bbox for page in output.document.pages for block in page.blocks
    )
    assert result["outcome"] == "COMPLETED" and result["result_sha256"] is None
    assert checkpoint["status"] == "COMPLETED"
    assert x.sql(
        "SELECT count(*) AS n FROM agent.processed_events WHERE job_id=%s", x.event.job_id
    ) == [{"n": 1}]

    (response,) = x.events("done")
    attempted = []

    def ambiguous_send(event):
        if event.event_id == response["id"]:
            attempted.append(event)
            raise ConnectionError("Simulated send with unknown delivery outcome")

    with pytest.raises(ConnectionError):
        while x.store.publish_response(ambiguous_send):
            pass
    assert x.events("done")[0]["status"] == "PENDING"
    delivered = []
    while x.store.publish_response(delivered.append):
        if any(event.event_id == response["id"] for event in delivered):
            break
    assert attempted[0] in delivered
    assert attempted[0].model_dump(mode="json") == response["payload"]
    assert x.events("done")[0]["status"] == "DISPATCHED" and x.job()["status"] == "COMPLETING"
    x.sql(
        "UPDATE agent.execution_jobs SET status='COMPLETED', finalized_at=now() WHERE id=%s",
        x.event.job_id,
    )
    assert x.job()["finalized_at"] is not None
    evidence = os.environ.get("AGENT_STUDIO_SHARED_TEST_EVIDENCE")
    if evidence:
        Path(evidence).write_text(
            json.dumps(
                {
                    "workflow": x.spec["agent"],
                    "version": x.spec["version"],
                    "tool": "pdf_extract@2.0.0",
                    "page_count": output.document.page_count,
                    "block_count": sum(len(page.blocks) for page in output.document.pages),
                    "total_pages": output.total_pages,
                    "extracted_pages": output.extracted_pages,
                    "worker_status": "COMPLETING",
                    "simulated_cms_status": x.job()["status"],
                    "checkpoint_fence": checkpoint["fencing_token"],
                    "result": result["result_payload"],
                    "response": response["payload"],
                },
                indent=2,
            ),
            encoding="utf-8",
        )


def test_restricted_login_and_untrusted_envelopes(execution):
    x = execution
    with connect(x.worker_dsn) as conn:
        assert conn.execute("SELECT current_user, session_user").fetchone() == (
            "as013a_worker",
            "as013a_worker",
        )
        assert conn.execute(
            "SELECT rolsuper,rolbypassrls,rolcreaterole FROM pg_roles WHERE rolname=current_user"
        ).fetchone() == (False, False, False)
        for table in ("execution_jobs", "execution_steps", "execution_results", "outbox_events"):
            assert conn.execute(f"SELECT count(*) FROM agent.{table}").fetchone() == (0,)
        with pytest.raises(errors.InsufficientPrivilege), conn.transaction():
            conn.execute("SELECT id FROM public.tenants")
        with pytest.raises(errors.InsufficientPrivilege), conn.transaction():
            conn.execute("SELECT id FROM public.claims")
        with pytest.raises(errors.InsufficientPrivilege), conn.transaction():
            conn.execute("SET ROLE agent_request_resolver_owner_proposed")
        conn.execute("SELECT set_config('app.current_tenant_id','2147483647',true)")
        assert (
            conn.execute(
                "SELECT id FROM agent.execution_jobs WHERE id=%s", (x.event.job_id,)
            ).fetchone()
            is None
        )
    with pytest.raises(ValueError, match="isolated"):
        SharedPostgresJobStore(x.worker_dsn, "not-enabled")
    wrong = SharedEvent(event_id=x.event.event_id, job_id=uuid4(), type="start")
    wrong_type = SharedEvent(event_id=x.event.event_id, job_id=x.event.job_id, type="resume")
    good = x.event.model_dump(mode="json")
    queue = ControlledQueue(
        json.dumps({**good, "tenant_id": x.tenant}),
        x.event.model_dump_json().replace("{", '{"type":"start",', 1),
        json.dumps({**good, "event_id": good["event_id"].upper()}),
        wrong.model_dump_json(),
        wrong_type.model_dump_json(),
    )
    for _ in range(5):
        assert asyncio.run(process_shared_next(x.store, queue, x.run))
    assert queue.acks == [] and x.storage.reads == 0 and x.job()["attempt"] == 0
    assert x.store.scan_tenants("recovery", after=x.tenant - 1, limit=1) == [x.tenant]


def test_concurrent_claim_fencing_and_recovery_restores_without_repeating_reader(execution):
    x = execution
    with ThreadPoolExecutor(max_workers=2) as pool:
        claims = list(pool.map(lambda _: x.store.claim_event(x.event, 30), range(2)))
    (job,) = [claim.job for claim in claims if claim.job is not None]
    assert all(claim.acknowledge for claim in claims) and job.fencing_token == 1
    assert x.store.renew(job, 60)
    assert (
        x.job()["lease_token"] == job.lease_token and x.job()["fencing_token"] == job.fencing_token
    )
    real_result = asyncio.run(x.run(job))
    assert x.storage.reads == 1
    x.expire()
    assert not x.store.save_checkpoint(job, "stale", 1, "pdf_extract", "2.0.0", {}, None)
    assert not x.store.renew(job, 60) and not x.store.complete(job, real_result)
    assert not x.store.schedule_retry(job, 0) and not x.store.fail(job, "STALE")
    assert x.store.recover_expired() >= 1
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    assert retry.event_id != x.event.event_id
    queue = ControlledQueue(retry.model_dump_json())
    assert asyncio.run(process_shared_next(x.store, queue, x.run))
    assert len(queue.acks) == 1 and x.storage.reads == 1
    assert x.job()["fencing_token"] == 2 and x.job()["attempt"] == 2
    assert x.result()[0]["result_payload"] == real_result
    assert len(x.events("done")) == 1


def test_retry_keeps_published_version_and_rejects_tampered_binding(execution):
    x = execution

    async def transient(job):
        raise RetryableError("isolated transient failure")

    initial = ControlledQueue(x.event.model_dump_json())
    policy = WorkerRetryPolicy(initial_seconds=0, max_seconds=0)
    assert asyncio.run(process_shared_next(x.store, initial, transient, retry_policy=policy))
    assert x.job()["status"] == "QUEUED" and not x.result() and x.storage.reads == 0
    newer = deepcopy(x.spec)
    newer["version"] = 2
    x.sql("UPDATE agent.agent_versions SET status='deprecated' WHERE id=%s", x.version)
    x.sql(
        """INSERT INTO agent.agent_versions(tenant_id,agent_id,version,status,yaml_spec,spec_json,
             spec_sha256,published_at,created_by) VALUES(%s,%s,2,'published',%s,%s,%s,now(),%s)""",
        x.tenant,
        x.agent,
        yaml.safe_dump(newer),
        Jsonb(newer),
        cms_document_digest(newer),
        x.tenant,
    )
    version_update = "UPDATE agent.agent_versions SET spec_sha256='tampered' WHERE id=%s"
    with pytest.raises(errors.RaiseException, match="immutable"):
        x.sql(version_update, x.version)
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    claim = x.store.claim_event(retry, 60).job
    assert claim.agent_version_id == x.version
    assert x.store.published_version(claim)[0]["version"] == 1
    asyncio.run(x.run(claim))
    x.sql(
        "UPDATE agent.execution_steps SET input_payload='{}'::jsonb WHERE job_id=%s", x.event.job_id
    )
    x.expire()
    assert x.store.recover_expired() >= 1
    latest = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    assert asyncio.run(
        process_shared_next(x.store, ControlledQueue(latest.model_dump_json()), x.run)
    )
    assert x.storage.reads == 1 and x.result()[0]["outcome"] == "FAILED"
    assert x.job()["error_code"] == "WorkflowSpecError" and len(x.events("done")) == 1


def test_result_and_done_outbox_rollback_together(execution):
    x = execution
    job = x.store.claim_event(x.event, 60).job
    result = asyncio.run(x.run(job))
    constraint = f"as013a_no_done_{x.event.job_id.hex}"
    # The static UUID comes from this test fixture. The constraint affects only its job.
    x.sql(
        f"ALTER TABLE agent.outbox_events ADD CONSTRAINT {constraint} CHECK "
        f"(job_id <> '{x.event.job_id}'::uuid OR event_type <> 'done')"
    )
    try:
        with pytest.raises(errors.CheckViolation):
            x.store.complete(job, result)
        assert x.job()["status"] == "RUNNING" and not x.result() and not x.events("done")
    finally:
        x.sql(f"ALTER TABLE agent.outbox_events DROP CONSTRAINT {constraint}")
    assert x.store.complete(job, result)
    assert len(x.result()) == len(x.events("done")) == 1


@pytest.mark.parametrize("payload", ["wrong_manifest", "wrong_tool", "wrong_source_bytes"])
def test_pins_and_frozen_source_fail_closed(execution, payload):
    x = execution
    if payload == "wrong_manifest":
        pinned = x.job()["pinned"] | {"input_manifest_sha256": "0" * 64}
        x.sql(
            "UPDATE agent.execution_jobs SET pinned=%s WHERE id=%s", Jsonb(pinned), x.event.job_id
        )
    elif payload == "wrong_tool":
        pinned = x.job()["pinned"]
        pinned["tools"]["pdf_extract@2.0.0"]["metadata_sha256"] = "0" * 64
        x.sql(
            "UPDATE agent.execution_jobs SET pinned=%s WHERE id=%s", Jsonb(pinned), x.event.job_id
        )
    else:
        (x.storage.root / "documents/pi_extraction.pdf").write_bytes(b"changed source bytes")
    queue = ControlledQueue(x.event.model_dump_json())
    assert asyncio.run(process_shared_next(x.store, queue, x.run))
    assert len(queue.acks) == 1 and x.result()[0]["outcome"] == "FAILED"
    assert not x.sql("SELECT 1 FROM agent.execution_steps WHERE job_id=%s", x.event.job_id)
    assert x.storage.reads == int(payload == "wrong_source_bytes")


def test_exhausted_lease_records_failure_and_no_retry_event(execution):
    x = execution
    x.sql("UPDATE agent.execution_jobs SET max_attempts=1 WHERE id=%s", x.event.job_id)
    job = x.store.claim_event(x.event, 60).job
    assert job is not None and job.attempts == 1
    x.expire()
    assert x.store.recover_expired() >= 1
    assert x.job()["status"] == "COMPLETING" and x.job()["error_code"] == "LEASE_EXPIRED"
    assert x.result()[0]["outcome"] == "FAILED"
    assert len(x.events("start")) == len(x.events("done")) == 1
