import asyncio
import json
import os
import signal
import subprocess
from tempfile import TemporaryFile
import sys
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from threading import Event
from uuid import uuid4

import pytest
from botocore.exceptions import EndpointConnectionError, ReadTimeoutError
from psycopg.types.json import Jsonb

from agent_studio.adapters.aws_clients import build_isolated_aws_client, validate_loopback_urls
from agent_studio.adapters.s3_storage import CmsS3Storage
from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.adapters.shared_sqs import SharedSqsRequests
from agent_studio.contracts.shared_worker import SharedEvent, SharedJob
from agent_studio.core.config import SharedWorkerSettings, WorkerRetryPolicy
from agent_studio.core.exceptions import AgentStudioError, StorageError
from agent_studio.tools.document.pdf_extraction.canonical_v2_models import PdfExtractOutput
from agent_studio.worker import shared_service
from agent_studio.worker.shared_execution import cms_document_digest
from tests.test_shared_postgres_worker import FIXTURE, Execution
from tests.test_shared_postgres_worker import execution as execution

ZERO_DELAY = WorkerRetryPolicy(initial_seconds=0, max_seconds=0)
REGION = "us-east-1"


@dataclass
class Transport:
    execution: Execution
    settings: SharedWorkerSettings
    sqs: object
    s3: object
    checkpoint_file: Path

    @property
    def source(self) -> dict:
        return self.execution.job()["input_manifest"]["references"][0]["storage"]

    def submit(self, event=None):
        queue = SharedSqsRequests(
            self.sqs, self.settings.request_queue_url, wait_seconds=0, visibility_seconds=10
        )
        queue.publish(event or self.execution.event)

    def mutate_manifest(self, change):
        row = self.execution.job()
        manifest, pinned = row["input_manifest"], row["pinned"]
        change(manifest["inputs"]["file"], manifest["references"][0]["storage"], manifest)
        pinned["input_manifest_sha256"] = cms_document_digest(manifest)
        self.execution.sql(
            "UPDATE agent.execution_jobs SET input_manifest=%s,pinned=%s WHERE id=%s",
            Jsonb(manifest),
            Jsonb(pinned),
            self.execution.event.job_id,
        )

    def run_cli(self, *, code=None, expected=0):
        env = os.environ.copy()
        for key, value in self.settings.model_dump(mode="json", exclude_none=True, exclude={"database_url"}).items():
            env[f"AGENT_STUDIO_SHARED_{key.upper()}"] = (
                value if isinstance(value, str) else json.dumps(value)
            )
        env["AGENT_STUDIO_SHARED_DATABASE_URL"] = self.settings.database_url.get_secret_value()
        env["AS013B_TEST_CLAIM_FILE"] = str(self.checkpoint_file)
        args = ["-m", "agent_studio.worker", "run-shared-worker", "--once"]
        if code is not None:
            args = ["-c", code]
        command = [sys.executable, *args]
        # On Windows, communicate() also waits for pipe reader threads after the
        # child exits. Capture to files so the deadline measures child exit.
        with TemporaryFile() as stdout, TemporaryFile() as stderr:
            child = subprocess.run(command, env=env, stdout=stdout, stderr=stderr, timeout=35)
            stdout.seek(0)
            stderr.seek(0)
            process = subprocess.CompletedProcess(command, child.returncode, stdout.read(), stderr.read())
        assert process.returncode == expected, process.stderr.decode(errors="replace")
        return process

    def done_messages(self) -> list[dict]:
        response = self.sqs.receive_message(
            QueueUrl=self.settings.response_queue_url, MaxNumberOfMessages=10, WaitTimeSeconds=1
        )
        messages = response.get("Messages", [])
        for msg in messages:
            self.sqs.delete_message(
                QueueUrl=self.settings.response_queue_url, ReceiptHandle=msg["ReceiptHandle"]
            )
        return [SharedEvent.from_wire(msg["Body"]).model_dump(mode="json") for msg in messages]

    def assert_done(self, outcome="COMPLETED") -> dict:
        x = self.execution
        (result,) = x.result()
        (response,) = x.events("done")
        assert x.job()["status"] == "COMPLETING" and x.job()["finalized_at"] is None
        assert result["outcome"] == outcome and result["import_status"] == "not_applicable"
        assert response["status"] == "DISPATCHED"
        return response["payload"]


def _evidence(filename, value):
    target = os.getenv("AGENT_STUDIO_TRANSPORT_EVIDENCE")
    if target:
        (Path(target) / filename).write_text(json.dumps(value, indent=2), encoding="utf-8")


@pytest.fixture
def transport(request, monkeypatch, tmp_path):
    endpoint = os.getenv("AGENT_STUDIO_TRANSPORT_TEST_ENDPOINT")
    admin = os.getenv("AGENT_STUDIO_TRANSPORT_TEST_ADMIN_DSN")
    worker = os.getenv("AGENT_STUDIO_TRANSPORT_TEST_WORKER_DSN")
    if not all((endpoint, admin, worker)):
        pytest.skip("Requires disposable shared PostgreSQL and a separate loopback Moto server")
    monkeypatch.setenv("AGENT_STUDIO_SHARED_TEST_ADMIN_DSN", admin)
    monkeypatch.setenv("AGENT_STUDIO_SHARED_TEST_WORKER_DSN", worker)
    x = request.getfixturevalue("execution")
    sqs = build_isolated_aws_client("sqs", endpoint, REGION)
    s3 = build_isolated_aws_client("s3", endpoint, REGION)
    try:
        token = uuid4().hex
        requests = sqs.create_queue(QueueName=f"agent-requests-{token}")["QueueUrl"]
        responses = sqs.create_queue(QueueName=f"agent-responses-{token}")["QueueUrl"]
        validate_loopback_urls(endpoint, requests, responses)
        bucket, artifacts = f"as013b-source-{token}", f"as013b-artifact-{token}"
        for name in (bucket, artifacts):
            s3.create_bucket(Bucket=name)
            s3.put_bucket_versioning(Bucket=name, VersioningConfiguration={"Status": "Enabled"})
        settings = SharedWorkerSettings(
            isolated_test=True,
            database_url=worker,
            request_queue_url=requests,
            response_queue_url=responses,
            aws_endpoint_url=endpoint,
            aws_region=REGION,
            source_bucket=bucket,
            source_prefix_templates=("documents/{tenant}/",),
            artifact_bucket=artifacts,
            wait_seconds=0,
            visibility_seconds=10,
            lease_seconds=10,
            heartbeat_seconds=0.5,
            recovery_seconds=0.1,
            response_seconds=0.1,
            retry=ZERO_DELAY,
            response_retry=ZERO_DELAY,
        )
        data = FIXTURE.read_bytes()
        key = f"documents/{x.tenant}/pi_extraction.pdf"
        old_version = s3.put_object(
            Bucket=bucket, Key=key, Body=data, ContentType="application/pdf"
        )["VersionId"]
        t = Transport(x, settings, sqs, s3, tmp_path / "crashed-job.json")

        def pin(ref, storage, _):
            ref["object_key"] = key
            storage.update(
                bucket=bucket,
                region=REGION,
                object_key=key,
                s3_version_id=old_version,
                sha256=sha256(data).hexdigest(),
                size_bytes=len(data),
            )

        t.mutate_manifest(pin)
        yield t
    finally:
        s3.close()
        sqs.close()


def _install_hook(monkeypatch, service_name, event, handler):
    factory = build_isolated_aws_client

    def build(service, endpoint, region):
        client = factory(service, endpoint, region)
        if service == service_name:
            client.meta.events.register(event, handler)
        return client

    monkeypatch.setattr(shared_service, "build_isolated_aws_client", build)


def _once(t):
    asyncio.run(shared_service.run_shared_service(t.settings, once=True))


def test_shared_cli_extracts_pinned_s3_version_and_deduplicates_sqs_delivery(transport):
    t, x = transport, transport.execution
    source = t.source
    latest = t.s3.put_object(
        Bucket=source["bucket"], Key=source["object_key"], Body=b"overwritten source is not a PDF"
    )["VersionId"]
    assert latest != source["s3_version_id"]
    t.submit()
    t.run_cli()
    done = t.assert_done()
    assert t.done_messages() == [done]
    execution = x.job()
    assert str(execution["document_version_id"]) != source["s3_version_id"]
    (checkpoint,) = x.sql("SELECT * FROM agent.execution_steps WHERE job_id=%s", x.event.job_id)
    output = PdfExtractOutput.model_validate(checkpoint["output_payload"])
    result = x.result()[0]["result_payload"]
    assert output.document.page_count == 2
    assert result == output.model_dump(mode="json", include={"document", "layout"})
    assert any(
        block.text == "Synthetic example" and block.bbox
        for page in output.document.pages
        for block in page.blocks
    )
    t.submit()
    t.run_cli()
    assert x.job()["attempt"] == 1
    assert x.sql(
        "SELECT count(*) AS n FROM agent.processed_events WHERE job_id=%s", x.event.job_id
    ) == [{"n": 1}]
    assert t.done_messages() == []
    x.sql(
        "UPDATE agent.execution_jobs SET status='COMPLETED',finalized_at=now() WHERE id=%s",
        x.event.job_id,
    )
    _evidence(
        "transport-smoke.json",
        {
            "workflow": x.spec["agent"],
            "tool": "pdf_extract@2.0.0",
            "request": x.event.model_dump(mode="json"),
            "response": done,
            "s3": {
                "pinned_version_id": source["s3_version_id"],
                "later_version_id": latest,
                "sha256": source["sha256"],
                "byte_length": source["size_bytes"],
                "cms_revision": str(execution["document_version_id"]),
            },
            "database": {
                "worker_state": execution["status"],
                "result": "COMPLETED",
                "fencing_token": checkpoint["fencing_token"],
                "checkpoint_rows": 1,
                "result_rows": 1,
                "done_outbox_rows": 1,
                "processed_event_count": 1,
                "simulated_cms_state": x.job()["status"],
            },
            "output": result,
        },
    )


def test_malformed_unresolved_and_forged_request_messages_remain_unacked(transport):
    t, x = transport, transport.execution
    good = x.event.model_dump(mode="json")
    bad = [
        json.dumps(good | {"tenant_id": x.tenant}),
        json.dumps(good | {"job_id": str(uuid4())}),
        json.dumps(good | {"type": "done"}),
        json.dumps(good | {"type": "resume"}),
        x.event.model_dump_json().replace("{", '{"type":"start",', 1),
    ]
    for body in bad:
        t.sqs.send_message(QueueUrl=t.settings.request_queue_url, MessageBody=body)
    for _ in bad:
        _once(t)
    counts = t.sqs.get_queue_attributes(
        QueueUrl=t.settings.request_queue_url,
        AttributeNames=[
            "ApproximateNumberOfMessagesNotVisible",
        ],
    )["Attributes"]
    assert counts["ApproximateNumberOfMessagesNotVisible"] == str(len(bad))
    assert x.job()["status"] == "PENDING" and x.job()["attempt"] == 0
    assert not x.sql("SELECT 1 FROM agent.processed_events WHERE job_id=%s", x.event.job_id)


def test_resume_envelope_claims_authorized_resuming_job(transport):
    t, x = transport, transport.execution
    resume = SharedEvent(event_id=x.event.event_id, job_id=x.event.job_id, type="resume")
    x.sql("UPDATE agent.execution_jobs SET status='RESUMING' WHERE id=%s", x.event.job_id)
    x.sql(
        "UPDATE agent.outbox_events SET event_type='resume',payload=%s WHERE id=%s",
        Jsonb(resume.model_dump(mode="json")),
        resume.event_id,
    )
    t.submit(resume)
    _once(t)
    done = t.assert_done()
    assert t.done_messages() == [done]
    assert x.sql(
        "SELECT event_type FROM agent.processed_events WHERE job_id=%s", x.event.job_id
    ) == [{"event_type": "resume"}]
    _evidence(
        "transport-resume.json", {"request": resume.model_dump(mode="json"), "response": done}
    )


@pytest.mark.parametrize(
    "problem",
    [
        "missing_object",
        "wrong_checksum",
        "missing_checksum",
        "deleted_version",
        "no_version",
        "null_version",
        "wrong_tenant_key",
        "wrong_cms_revision",
        "wrong_region",
        "wrong_bucket",
        "missing_size",
        "incorrect_size",
        "size_conflict",
        "invalid_size",
        "boolean_size",
        "negative_size",
        "zero_size",
        "fractional_size",
        "null_size",
        "size_limit",
    ],
)
def test_s3_authorization_and_pinned_source_fail_closed(transport, problem):
    t, x = transport, transport.execution
    source = t.source

    def corrupt(ref, storage, _):
        if problem == "wrong_checksum":
            ref["sha256"] = storage["sha256"] = "0" * 64
        elif problem == "missing_checksum":
            ref["sha256"] = None
        elif problem == "missing_object":
            ref["object_key"] = storage["object_key"] = f"documents/{x.tenant}/missing.pdf"
        elif problem == "no_version":
            storage.pop("s3_version_id")
        elif problem == "null_version":
            storage["s3_version_id"] = "null"
        elif problem == "wrong_tenant_key":
            ref["object_key"] = storage["object_key"] = f"documents/{x.tenant + 1}/pi.pdf"
        elif problem == "wrong_cms_revision":
            ref["version_id"] = str(x.tenant + 1)
        elif problem == "wrong_region":
            storage["region"] = "us-west-1"
        elif problem == "wrong_bucket":
            storage["bucket"] = t.settings.artifact_bucket
        elif problem == "missing_size":
            storage.pop("size_bytes")
        elif problem == "incorrect_size":
            storage["size_bytes"] += 1
        elif problem == "size_conflict":
            storage["content_length"] = storage["size_bytes"] + 1
        elif problem in {
            "invalid_size",
            "boolean_size",
            "negative_size",
            "zero_size",
            "fractional_size",
            "null_size",
        }:
            storage["size_bytes"] = {
                "invalid_size": "123",
                "boolean_size": True,
                "negative_size": -1,
                "zero_size": 0,
                "fractional_size": 1.5,
                "null_size": None,
            }[problem]

    if problem == "deleted_version":
        latest = t.s3.put_object(
            Bucket=source["bucket"], Key=source["object_key"], Body=FIXTURE.read_bytes()
        )["VersionId"]
        assert latest != source["s3_version_id"]
        t.s3.delete_object(
            Bucket=source["bucket"], Key=source["object_key"], VersionId=source["s3_version_id"]
        )
    elif problem == "size_limit":
        t.settings.max_input_bytes = 32
    if problem == "fractional_size":
        # The pinned-spec digest rejects fractional numbers before the Worker can route them.
        # Exercise the storage adapter directly as well, without rewriting the pinned fixture.
        manifest = x.job()["input_manifest"]
        corrupt(manifest["inputs"]["file"], manifest["references"][0]["storage"], manifest)
        with pytest.raises(StorageError, match="immutable CMS source"):
            _source_storage(t, manifest)
        return
    t.mutate_manifest(corrupt)
    t.submit()
    _once(t)
    assert t.done_messages() == [t.assert_done("FAILED")]
    assert x.job()["attempt"] == 1 and len(x.events("start")) == 1
    assert not x.sql("SELECT 1 FROM agent.execution_steps WHERE job_id=%s", x.event.job_id)


def _source_storage(t, manifest):
    return CmsS3Storage(
        t.s3,
        tenant_id=t.execution.tenant,
        job_id=str(t.execution.event.job_id),
        manifest=manifest,
        source_bucket=t.settings.source_bucket,
        source_prefixes=(f"documents/{t.execution.tenant}/",),
        artifact_bucket=t.settings.artifact_bucket,
        artifact_prefix=t.settings.artifact_prefix,
        max_input_bytes=t.settings.max_input_bytes,
        max_artifact_bytes=t.settings.max_artifact_bytes,
    )


@pytest.mark.parametrize("include_size_bytes", [False, True], ids=["legacy", "matching-fields"])
def test_shared_worker_accepts_supported_source_length_shapes(transport, include_size_bytes):
    def use_legacy_length(_, storage, __):
        storage["content_length"] = storage["size_bytes"]
        if not include_size_bytes:
            storage.pop("size_bytes")

    transport.mutate_manifest(use_legacy_length)
    transport.submit()
    _once(transport)
    transport.assert_done()


def test_transient_s3_get_leaves_durable_retry_then_completes(transport, monkeypatch):
    t, x = transport, transport.execution
    calls = []

    def temporary(params, **_):
        calls.append(params["query_string"].get("versionId"))
        if len(calls) == 1:
            raise EndpointConnectionError(endpoint_url=t.settings.aws_endpoint_url)

    _install_hook(monkeypatch, "s3", "before-call.s3.GetObject", temporary)
    t.submit()
    _once(t)
    assert x.job()["status"] == "QUEUED" and not x.result()
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    assert retry.event_id != x.event.event_id
    t.submit(retry)
    _once(t)
    assert t.done_messages() == [t.assert_done()]
    assert calls == [t.source["s3_version_id"]] * 2 and x.job()["attempt"] == 2


def test_transient_sqs_receive_and_delete_recover_without_reexecuting(transport, monkeypatch):
    t, x = transport, transport.execution
    original = build_isolated_aws_client
    receive_failures = 0
    delete_failures = 0
    receipts = []

    def receive(**_):
        nonlocal receive_failures
        if not receive_failures:
            receive_failures += 1
            raise EndpointConnectionError(endpoint_url=t.settings.aws_endpoint_url)

    def received(parsed, **_):
        receipts.extend(msg["ReceiptHandle"] for msg in parsed.get("Messages", []))

    def delete(**_):
        nonlocal delete_failures
        if not delete_failures:
            assert x.job()["status"] == "RUNNING"
            assert x.sql("SELECT 1 FROM agent.processed_events WHERE job_id=%s", x.event.job_id)
            delete_failures += 1
            raise ReadTimeoutError(endpoint_url=t.settings.request_queue_url)

    def clients(service, endpoint, region):
        client = original(service, endpoint, region)
        if service == "sqs":
            client.meta.events.register("before-call.sqs.ReceiveMessage", receive)
            client.meta.events.register("after-call.sqs.ReceiveMessage", received)
            client.meta.events.register("before-call.sqs.DeleteMessage", delete)
        return client

    async def run():
        stop = asyncio.Event()
        service = asyncio.create_task(shared_service.run_shared_service(t.settings, stop=stop))
        try:
            async with asyncio.timeout(12):
                while not await asyncio.to_thread(x.result):
                    if service.done():
                        service.result()
                    await asyncio.sleep(0.05)
        finally:
            stop.set()
            await service

    monkeypatch.setattr(shared_service, "build_isolated_aws_client", clients)
    t.submit()
    asyncio.run(run())
    assert receive_failures == delete_failures == 1 and receipts
    t.sqs.change_message_visibility(
        QueueUrl=t.settings.request_queue_url, ReceiptHandle=receipts[0], VisibilityTimeout=0
    )
    _once(t)
    assert len(receipts) == 2 and x.job()["attempt"] == 1
    assert t.done_messages() == [t.assert_done()]
    assert x.sql(
        "SELECT count(*) AS n FROM agent.processed_events WHERE job_id=%s", x.event.job_id
    ) == [{"n": 1}]


def test_response_send_after_broker_acceptance_reuses_event_uuid(transport, monkeypatch):
    t, x = transport, transport.execution
    calls = 0

    def lose_broker_reply(**_):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise ReadTimeoutError(endpoint_url=t.settings.response_queue_url)

    _install_hook(monkeypatch, "sqs", "after-call.sqs.SendMessage", lose_broker_reply)
    t.submit()
    _once(t)
    (pending,) = x.events("done")
    assert pending["status"] == "PENDING" and pending["attempts"] == 1
    _once(t)
    assert x.events("done")[0]["attempts"] == 2 and calls == 2
    done = t.assert_done()
    assert t.done_messages() == [done, done]
    assert done == pending["payload"]
    _evidence(
        "transport-response-retry.json",
        {
            "first_status": pending["status"],
            "dispatch_attempts": 2,
            "broker_deliveries": [done, done],
            "authoritative_done_events": 1,
        },
    )


def test_expired_process_recovers_checkpoint_without_s3_reread(transport, monkeypatch):
    t, x = transport, transport.execution
    crash = """
import os
from pathlib import Path
from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.worker.__main__ import main
original = SharedPostgresJobStore.save_checkpoint
def save_and_exit(store, job, *args):
    if not original(store, job, *args):
        raise RuntimeError("checkpoint rejected")
    Path(os.environ["AS013B_TEST_CLAIM_FILE"]).write_text(job.model_dump_json(), encoding="utf-8")
    os._exit(73)
SharedPostgresJobStore.save_checkpoint = save_and_exit
main(["run-shared-worker", "--once"])
"""
    t.submit()
    t.run_cli(code=crash, expected=73)
    old = SharedJob.model_validate_json(t.checkpoint_file.read_bytes())
    assert x.job()["status"] == "RUNNING" and not x.result()
    assert x.sql("SELECT status FROM agent.execution_steps WHERE job_id=%s", x.event.job_id) == [
        {"status": "COMPLETED"}
    ]
    x.expire()
    assert not x.store.complete(old, {}) and not x.store.renew(old, 10)
    assert not x.store.save_checkpoint(old, "stale", 1, "pdf_extract", "2.0.0", {}, {})
    reads = []

    def count_reads(**_):
        reads.append(True)

    _install_hook(monkeypatch, "s3", "before-call.s3.GetObject", count_reads)
    _once(t)
    assert x.job()["status"] == "QUEUED"
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    t.submit(retry)
    _once(t)
    assert not reads and x.job()["fencing_token"] == 2
    assert t.done_messages() == [t.assert_done()]
    _evidence(
        "transport-recovery.json",
        {
            "exit_code": 73,
            "original_event": x.event.model_dump(mode="json"),
            "recovery_event": retry.model_dump(mode="json"),
            "prior_fence": old.fencing_token,
            "new_fence": x.job()["fencing_token"],
            "s3_reads_after_recovery": len(reads),
            "final_result_rows": len(x.result()),
            "done_outbox_rows": len(x.events("done")),
        },
    )


def test_artifact_writes_are_job_scoped_retry_safe_and_fenced(transport):
    t, x = transport, transport.execution
    job = x.store.claim_event(x.event, 60).job
    storage = CmsS3Storage(
        t.s3,
        tenant_id=job.tenant_id,
        job_id=job.job_id,
        manifest=job.input_manifest,
        source_bucket=t.settings.source_bucket,
        source_prefixes=(f"documents/{job.tenant_id}/",),
        artifact_bucket=t.settings.artifact_bucket,
        artifact_prefix="artifacts/",
        max_input_bytes=t.settings.max_input_bytes,
        max_artifact_bytes=512,
        artifact_claim=lambda: x.store.has_live_claim(job),
    )
    payload = b'{"synthetic":"artifact"}'

    def write(*, name="result.json", content=payload, media="application/json", job_id=job.job_id):
        return asyncio.run(storage.write_artifact(job_id, name, content, media))

    key = write()
    assert write() == key
    digest = sha256(payload).hexdigest()
    assert key == f"artifacts/{job.tenant_id}/{job.job_id}/{digest}/result.json"
    objects = t.s3.list_object_versions(Bucket=t.settings.artifact_bucket, Prefix=key)["Versions"]
    assert len(objects) == 1
    head = t.s3.head_object(Bucket=t.settings.artifact_bucket, Key=key)
    assert head["ContentType"] == "application/json" and head["ContentLength"] == len(payload)
    assert head["Metadata"]["sha256"] == digest
    for invalid in (
        {"name": "../outside"},
        {"name": "bad%2fpath"},
        {"job_id": str(uuid4())},
        {"content": bytes(513)},
        {"media": "header\r\ninjection"},
        {"media": "text/plain"},
    ):
        with pytest.raises(StorageError):
            write(**invalid)

    def expire_after_upload(**_):
        x.expire()

    t.s3.meta.events.register("after-call.s3.PutObject", expire_after_upload)
    with pytest.raises(StorageError, match="lost its claim"):
        write(name="stale-race.json")
    assert not x.store.save_checkpoint(job, "stale", 0, "pdf_extract", "2.0.0", {}, {"key": key})
    assert not x.store.complete(job, {"key": key})
    with pytest.raises(StorageError, match="live authorized claim"):
        write()
    assert not x.result() and not x.events("done")
    _evidence(
        "transport-artifact.json",
        {
            "sha256": digest,
            "byte_length": len(payload),
            "media_type": head["ContentType"],
            "same_key_versions": len(objects),
            "stale_authoritative_result_rows": len(x.result()),
        },
    )


def test_sigint_stops_polling_and_drains_claimed_work(transport, monkeypatch):
    t, x = transport, transport.execution
    original = SharedPostgresJobStore.save_checkpoint
    release = Event()

    async def run():
        committed = asyncio.Event()
        loop = asyncio.get_running_loop()
        t.settings.heartbeat_seconds = 0.1

        def gated(store, *args):
            saved = original(store, *args)
            loop.call_soon_threadsafe(committed.set)
            if not release.wait(10):
                raise RuntimeError("test did not release the checkpoint gate")
            return saved

        monkeypatch.setattr(SharedPostgresJobStore, "save_checkpoint", gated)
        service = asyncio.create_task(shared_service.run_shared_service(t.settings))
        try:
            await asyncio.wait_for(committed.wait(), 12)
            heartbeat = x.job()["heartbeat_at"]
            async with asyncio.timeout(3):
                while (await asyncio.to_thread(x.job))["heartbeat_at"] <= heartbeat:
                    await asyncio.sleep(0.05)
            signal.raise_signal(signal.SIGINT)
            await asyncio.sleep(0)
            assert not service.done() and x.job()["status"] == "RUNNING"
        finally:
            release.set()
            await asyncio.wait_for(service, 12)

    t.submit()
    asyncio.run(run())
    _once(t)
    assert t.done_messages() == [t.assert_done()]


def test_shared_startup_gates_production_endpoints_and_admin_login(transport):
    t = transport
    for changes, message in (
        ({"isolated_test": False}, "explicitly approved regular or isolated runtime"),
        ({"response_queue_url": "https://sqs.us-east-1.amazonaws.com/123/queue"}, "loopback"),
        ({"database_url": t.execution.admin_dsn}, "restricted"),
        ({"artifact_prefix": "../unsafe/"}, "key"),
    ):
        settings = SharedWorkerSettings.model_validate(t.settings.model_dump() | changes)
        with pytest.raises(AgentStudioError, match=message):
            with shared_service.build_shared_service(settings):
                pytest.fail("Startup passed with invalid deployment settings")


def test_fifo_sqs_uses_job_group_and_event_deduplication_ids(transport):
    t, x = transport, transport.execution
    t.settings.request_queue_url, t.settings.response_queue_url = (
        t.sqs.create_queue(
            QueueName=f"{purpose}-{uuid4().hex}.fifo", Attributes={"FifoQueue": "true"}
        )["QueueUrl"]
        for purpose in ("requests", "responses")
    )
    validate_loopback_urls(
        t.settings.aws_endpoint_url, t.settings.request_queue_url, t.settings.response_queue_url
    )
    t.submit()
    (request,) = t.sqs.receive_message(
        QueueUrl=t.settings.request_queue_url, MessageSystemAttributeNames=["All"]
    )["Messages"]
    assert request["Attributes"]["MessageGroupId"] == str(x.event.job_id)
    assert request["Attributes"]["MessageDeduplicationId"] == str(x.event.event_id)
    t.sqs.change_message_visibility(
        QueueUrl=t.settings.request_queue_url,
        ReceiptHandle=request["ReceiptHandle"],
        VisibilityTimeout=0,
    )
    _once(t)
    done = t.assert_done()
    (response,) = t.sqs.receive_message(
        QueueUrl=t.settings.response_queue_url, MessageSystemAttributeNames=["All"]
    )["Messages"]
    assert response["Attributes"]["MessageGroupId"] == done["job_id"]
    assert response["Attributes"]["MessageDeduplicationId"] == done["event_id"]
    assert SharedEvent.from_wire(response["Body"]).model_dump(mode="json") == done


def test_outbox_retry_budget_exhaustion_keeps_one_authoritative_event(transport, monkeypatch):
    t, x = transport, transport.execution
    t.settings.response_retry = WorkerRetryPolicy(max_attempts=2, initial_seconds=0, max_seconds=0)
    calls = 0

    def unavailable(**_):
        nonlocal calls
        calls += 1
        raise EndpointConnectionError(endpoint_url=t.settings.aws_endpoint_url)

    _install_hook(monkeypatch, "sqs", "before-call.sqs.SendMessage", unavailable)
    t.submit()
    _once(t)
    (pending,) = x.events("done")
    assert pending["status"] == "PENDING" and pending["attempts"] == 1
    _once(t)
    _once(t)
    (exhausted,) = x.events("done")
    assert calls == exhausted["attempts"] == 2 and exhausted["payload"] == pending["payload"]
    assert exhausted["status"] == "FAILED" and exhausted["last_error"] == "SQS_TRANSIENT_SEND"
    assert x.job()["status"] == "COMPLETING" and len(x.result()) == 1
    assert not t.done_messages()
