"""Isolated D07 acceptance through the shared Worker and PostgreSQL job store."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace
from uuid import uuid4

import pytest
import yaml
from psycopg import connect
from psycopg.errors import ForeignKeyViolation
from psycopg.types.json import Jsonb

from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.shared_worker import SharedEvent
from agent_studio.core.exceptions import RetryableError, WorkflowCancelled, WorkflowExecutionError
from agent_studio.worker.shared_execution import build_shared_job_runner, process_shared_next
from tests.test_human_approval_runtime import approval_job as approval_job
from tests.test_human_approval_runtime import deliver, fixture_decision
from tests.test_shared_postgres_worker import ControlledQueue
from tests.test_shared_postgres_worker import execution as execution
from tests.tools.catalog.test_catalog_integration import publish_fixture_workflow


def compose(x, *, human=False, store_type=SharedPostgresJobStore):
    store = store_type(
        x.worker_dsn,
        "p02a-fixture",
        isolated_test=True,
        isolated_human_approval=human,
        isolated_active_cancellation=True,
    )
    registry = build_registry(include_transport_pdf_v2=True, include_human_approval_candidate=human)
    return store, build_shared_job_runner(store, registry, x.storage), registry


def cms_request(x, *, metadata=None, before_write=None):
    """Simulate the existing CMS job-locked request transaction with isolated data."""
    with connect(x.admin_dsn) as conn:
        (status,) = conn.execute(
            "SELECT status FROM agent.execution_jobs WHERE id=%s AND tenant_id=%s FOR UPDATE",
            (x.event.job_id, x.tenant),
        ).fetchone()
        if status in {"COMPLETING", "COMPLETED", "DONE", "CANCELLED", "FAILED"}:
            return "already_terminal"
        if before_write is not None:
            before_write()
        record = (
            metadata
            if metadata is not None
            else {
                "requested_by": x.tenant,
                "status_at_request": status,
            }
        )
        conn.execute(
            """
            INSERT INTO agent.execution_logs(tenant_id,job_id,level,event_code,message,metadata)
            VALUES(%s,%s,'WARN','CANCEL_REQUESTED','Synthetic CMS request',%s)
            """,
            (x.tenant, x.event.job_id, Jsonb(record)),
        )
    return "requested"


def checkpoints(x):
    return x.sql(
        "SELECT * FROM agent.execution_steps WHERE job_id=%s ORDER BY step_index", x.event.job_id
    )


def assert_cancelled(x):
    row = x.job()
    assert row["status"] == "COMPLETING" and row["finalized_at"] is None
    assert row["lease_token"] is row["lease_expires_at"] is row["worker_id"] is None
    assert row["error_code"] is None and not row["error_retryable"]
    (result,) = x.result()
    assert result["outcome"] == "CANCELLED" and result["result_payload"] is None
    assert result["import_status"] == "not_applicable" and result["result_sha256"] is None
    (event,) = x.events("done")
    assert event["payload"] == {
        "event_id": str(event["id"]),
        "job_id": str(row["id"]),
        "type": "done",
    }


@pytest.fixture
def two_steps(execution, tmp_path):
    x = execution
    spec = x.spec
    spec["agent"] = "cancellation-two-steps"
    spec["steps"].append(dict(spec["steps"][0], id="second"))
    path = tmp_path / "cancellation.yaml"
    path.write_text(yaml.safe_dump(spec), encoding="utf-8")
    publish_fixture_workflow(SimpleNamespace(execution=x), path, {})
    return x


def test_cancellation_before_next_step_preserves_prior_checkpoint(two_steps, monkeypatch):
    x = two_steps
    store, run, _ = compose(x)
    save = store.save_checkpoint
    committed = []

    def request_after_checkpoint(*args):
        assert save(*args)
        committed.extend(checkpoints(x))
        assert cms_request(x) == cms_request(x) == "requested"
        return True

    monkeypatch.setattr(store, "save_checkpoint", request_after_checkpoint)
    assert len(deliver(store, run, x.event, x.event)) == 2
    assert checkpoints(x) == committed and len(committed) == 1 and x.storage.reads == 1
    assert_cancelled(x)


def test_request_immediately_before_checkpoint_blocks_its_commit(execution, monkeypatch):
    x = execution
    store, run, _ = compose(x)
    save = store.save_checkpoint

    def request_before_checkpoint(*args):
        assert cms_request(x) == "requested"
        return save(*args)

    monkeypatch.setattr(store, "save_checkpoint", request_before_checkpoint)
    deliver(store, run, x.event)
    assert not checkpoints(x) and x.storage.reads == 1
    assert_cancelled(x)


@pytest.mark.parametrize("cooperative", [True, False], ids=["cooperative", "non-interruptible"])
def test_in_flight_tools_stop_only_at_safe_points(two_steps, monkeypatch, cooperative):
    x = two_steps
    store, run, registry = compose(x)
    tool = registry.get("pdf_extract", "2.0.0")
    actual = tool.run
    finished = []

    async def exercise():
        entered, proceed = asyncio.Event(), asyncio.Event()

        async def execute(config, data, ctx):
            entered.set()
            await proceed.wait()
            if cooperative:
                await ctx.check_cancellation()
            output = await actual(config, data, ctx)
            finished.append(ctx.step_id)
            return output

        monkeypatch.setattr(tool, "run", execute)
        queue = ControlledQueue(x.event.model_dump_json())
        task = asyncio.create_task(process_shared_next(store, queue, run))
        await entered.wait()
        assert await asyncio.to_thread(cms_request, x) == "requested"
        assert x.job()["status"] == "RUNNING" and not task.done()
        assert not x.result() and x.job()["lease_token"] is not None
        proceed.set()
        assert await task and len(queue.acks) == 1

    asyncio.run(asyncio.wait_for(exercise(), timeout=12))
    assert finished == ([] if cooperative else ["extract"])
    assert x.storage.reads == (0 if cooperative else 1) and not checkpoints(x)
    assert_cancelled(x)


@pytest.mark.parametrize("action", ["complete", "fail", "retry"])
def test_request_after_final_boundary_beats_completion_failure_and_retry(execution, action):
    x = execution
    store, run, _ = compose(x)

    async def request_at_finish(job):
        result = await run(job)
        assert cms_request(x) == "requested"
        if action == "fail":
            raise ValueError("synthetic permanent failure")
        if action == "retry":
            raise RetryableError("synthetic transient failure")
        return result

    deliver(store, request_at_finish, x.event)
    assert_cancelled(x)
    assert len(checkpoints(x)) == len(x.events("start")) == 1


@pytest.mark.parametrize("first", ["request", "completion"])
def test_request_and_completion_serialize_on_job_row(execution, monkeypatch, first):
    x = execution
    store, run, _ = compose(x)
    job = store.claim_event(x.event, 60).job
    result = asyncio.run(run(job))
    entered, release, racing = Event(), Event(), Event()

    def pause():
        entered.set()
        assert release.wait(5)

    def concurrent(action):
        racing.set()
        return action()

    def complete():
        return store.complete(job, result)

    def request():
        return cms_request(x)

    with ThreadPoolExecutor(max_workers=2) as pool:
        if first == "completion":
            write = store._result

            def before_result(*args):
                pause()
                write(*args)

            monkeypatch.setattr(store, "_result", before_result)
            winner = pool.submit(complete)
            defeat = request
        else:
            winner = pool.submit(cms_request, x, before_write=pause)
            defeat = complete
        try:
            assert entered.wait(5)
            loser = pool.submit(concurrent, defeat)
            assert racing.wait(5)
        finally:
            release.set()
        if first == "completion":
            assert winner.result() and loser.result() == "already_terminal"
            (row,) = x.result()
            assert row["outcome"] == "COMPLETED" and len(x.events("done")) == 1
            assert not store.cancel(job)
        else:
            assert winner.result() == "requested"
            with pytest.raises(WorkflowCancelled):
                loser.result()
    if first == "request":
        assert store.cancel(job)
        assert_cancelled(x)


def test_committed_failure_is_preserved_when_cancel_arrives_later(execution):
    x = execution
    store, _, _ = compose(x)
    job = store.claim_event(x.event, 60).job
    assert store.fail(job, "SyntheticFailure")
    assert cms_request(x) == "already_terminal" and not store.cancel(job)
    (result,) = x.result()
    assert result["outcome"] == "FAILED" and len(x.events("done")) == 1


def test_expired_worker_cannot_write_and_recovery_honors_request(execution):
    x = execution
    store, run, _ = compose(x)
    job = store.claim_event(x.event, 60).job
    assert asyncio.run(run(job))
    snapshot = checkpoints(x)
    cms_request(x)
    x.expire()
    assert not store.cancel(job) and not store.complete(job, {}) and not store.renew(job, 60)
    assert not store.save_checkpoint(job, "late", 1, "pdf_extract", "2.0.0", {}, {})
    with pytest.raises(WorkflowExecutionError, match="lost its claim"):
        store.check_cancellation(job)
    restarted, run, _ = compose(x)
    assert restarted.recover_expired() >= 1
    assert_cancelled(x)
    restarted.recover_expired()
    assert len(deliver(restarted, run, x.event, x.event)) == 2
    assert checkpoints(x) == snapshot and x.storage.reads == 1 and len(x.events("start")) == 1
    assert_cancelled(x)


def test_recovery_delivery_cancels_queued_job_without_another_claim(execution):
    x = execution
    store, run, _ = compose(x)
    job = store.claim_event(x.event, 60).job
    cms_request(x)
    x.expire()
    # Simulate an older recovery process having already requeued the request.
    assert x.store.recover_expired() >= 1
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    assert len(deliver(store, run, retry, retry)) == 2
    assert x.job()["attempt"] == job.attempts == 1 and x.storage.reads == 0
    assert_cancelled(x)


@pytest.mark.parametrize("actor", ["17", -1, True, 2147483648, None])
def test_malformed_cancellation_evidence_cannot_cancel(execution, actor):
    x = execution
    store, run, _ = compose(x)
    job = store.claim_event(x.event, 60).job
    cms_request(x, metadata={"requested_by": actor, "status_at_request": "RUNNING"})
    assert not store.cancel(job)
    assert store.complete(job, asyncio.run(run(job)))
    assert x.result()[0]["outcome"] == "COMPLETED"


def test_foreign_tenant_and_untrusted_message_cannot_cancel(execution):
    x = execution
    store, run, _ = compose(x)
    job = store.claim_event(x.event, 60).job
    other = uuid4().int % 2_000_000_000 + 1
    x.sql("INSERT INTO public.tenants VALUES (%s)", other)
    with pytest.raises(ForeignKeyViolation):
        x.sql(
            """
            INSERT INTO agent.execution_logs(tenant_id,job_id,level,event_code,message,metadata)
            VALUES(%s,%s,'WARN','CANCEL_REQUESTED','Wrong tenant',%s)
            """,
            other,
            x.event.job_id,
            Jsonb({"requested_by": other, "status_at_request": "RUNNING"}),
        )
    message = ControlledQueue(x.event.model_copy(update={"type": "cancel"}).model_dump_json())
    assert asyncio.run(process_shared_next(store, message, run)) and not message.acks
    assert not store.cancel(job.model_copy(update={"tenant_id": other})) and not store.cancel(job)
    assert store.complete(job, asyncio.run(run(job)))
    assert x.result()[0]["outcome"] == "COMPLETED"


def test_default_gate_ignores_advisory_request(execution):
    x = execution
    job = x.store.claim_event(x.event, 60).job
    cms_request(x)
    assert not x.store.cancel(job)
    assert x.store.complete(job, asyncio.run(x.run(job)))
    assert x.result()[0]["outcome"] == "COMPLETED"


def test_cancellation_result_and_outbox_roll_back_together(execution, monkeypatch):
    x = execution
    store, run, _ = compose(x)
    job = store.claim_event(x.event, 60).job
    cms_request(x)
    original = store._result

    def write_then_fail(*args):
        original(*args)
        raise RuntimeError("synthetic failure after outbox insert")

    monkeypatch.setattr(store, "_result", write_then_fail)
    with pytest.raises(RuntimeError, match="after outbox insert"):
        store.cancel(job)
    assert x.job()["status"] == "RUNNING" and x.job()["lease_token"] == job.lease_token
    assert not x.result() and not x.events("done")
    assert not store.claim_event(x.event, 60).job
    x.expire()
    restarted, _, _ = compose(x)
    assert restarted.recover_expired() >= 1
    assert_cancelled(x)


def test_cancel_wins_inside_approval_suspension_transaction(approval_job, monkeypatch):
    a = approval_job
    x = a.execution
    store, run, _ = compose(x, human=True)
    suspend = store.suspend_for_approval

    def request_before_suspend(*args):
        cms_request(x)
        return suspend(*args)

    monkeypatch.setattr(store, "suspend_for_approval", request_before_suspend)
    deliver(store, run, x.event)
    assert not a.tasks() and len(a.steps()) == 1 and x.storage.reads == 1
    assert_cancelled(x)


@pytest.mark.parametrize("during_resume", [False, True], ids=["waiting", "resuming"])
def test_cancelled_approval_does_not_resume(approval_job, monkeypatch, during_resume):
    a = approval_job
    x = a.execution
    store, run, _ = compose(x, human=True)
    deliver(store, run, x.event)
    snapshot = a.steps()
    if during_resume:
        restore = store.restore_approval_checkpoint

        def request_before_promotion(*args, **kwargs):
            cms_request(x)
            return restore(*args, **kwargs)

        monkeypatch.setattr(store, "restore_approval_checkpoint", request_before_promotion)
    else:
        cms_request(x)
        assert x.job()["status"] == "WAITING_APPROVAL" and a.tasks()[0]["status"] == "PENDING"
        assert not x.result()
    decision = fixture_decision(a)
    assert len(deliver(store, run, decision, decision)) == 2
    assert a.steps() == snapshot and a.tasks()[0]["status"] == "APPROVED"
    assert x.storage.reads == 1
    assert_cancelled(x)
