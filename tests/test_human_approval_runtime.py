"""P01-A through the existing Worker, runner and PostgreSQL regression fixture."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from types import SimpleNamespace
from uuid import uuid4

import pytest
import yaml
from psycopg import connect
from psycopg.types.json import Jsonb

from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.shared_worker import SharedEvent
from agent_studio.core.exceptions import (
    ToolConfigError,
    ToolInputError,
    WorkflowExecutionError,
    WorkflowSpecError,
)
from agent_studio.tools.catalog.human_approval.tool import HUMAN_APPROVAL, HumanApprovalTool
from agent_studio.tools.context import ToolContext
from agent_studio.worker.shared_execution import build_shared_job_runner, process_shared_next
from tests.test_shared_postgres_worker import ControlledQueue
from tests.test_shared_postgres_worker import execution as execution
from tests.tools.catalog.test_catalog_integration import publish_fixture_workflow


@pytest.fixture
def approval_job(execution, tmp_path):
    x = execution
    registry = build_registry(include_transport_pdf_v2=True, include_human_approval_candidate=True)
    wire = x.spec
    wire["agent"] = "approval-runtime-fixture"
    wire["steps"] += [
        {
            "id": "review",
            "type": "human_approval",
            "tool_version": "1.0.0",
            "config": {"eligible_roles": ["tenant-admin"], "eligible_user_ids": [x.tenant]},
            "input": {"summary": "Review the synthetic PDF."},
        },
        {
            "id": "after_review",
            "type": "pdf_extract",
            "tool_version": "2.0.0",
            "input": {"document": "${inputs.file}"},
        },
    ]
    wire["outputs"] |= {
        "approved": "${review.output.approved}",
        "after": "${after_review.output.document}",
    }
    path = tmp_path / "approval.yaml"
    path.write_text(yaml.safe_dump(wire), encoding="utf-8")
    pinned = publish_fixture_workflow(
        SimpleNamespace(execution=x),
        path,
        {},
        candidate_metadata=registry.describe_one(*HUMAN_APPROVAL),
    )

    def composition(store_type=SharedPostgresJobStore):
        store = store_type(
            x.worker_dsn, "p01a-fixture", isolated_test=True, isolated_human_approval=True
        )
        return store, build_shared_job_runner(store, registry, x.storage)

    def tasks():
        return x.sql("SELECT * FROM agent.approval_tasks WHERE job_id=%s", x.event.job_id)

    def steps():
        return x.sql(
            "SELECT * FROM agent.execution_steps WHERE job_id=%s ORDER BY step_index",
            x.event.job_id,
        )

    return SimpleNamespace(
        execution=x,
        pinned=pinned,
        compose=composition,
        tasks=tasks,
        steps=steps,
    )


def deliver(store, run, *events):
    queue = ControlledQueue(*(event.model_dump_json() for event in events))

    async def consume():
        for _ in events:
            assert await process_shared_next(store, queue, run)

    asyncio.run(asyncio.wait_for(consume(), timeout=12))
    return queue.acks


def fixture_decision(a, *, status="APPROVED", actor=None, expired=False, link="exact"):
    """Emulate only CMS's decision transaction plus the proposed server-owned ID."""
    x = a.execution
    event = SharedEvent(event_id=uuid4(), job_id=x.event.job_id, type="resume")
    actor = x.tenant if actor is None else actor
    payload = {"decision": status.lower(), "decided_by": actor}
    if link != "missing":
        payload["resume_event_id"] = str(event.event_id if link == "exact" else uuid4())
    with connect(x.admin_dsn) as conn:
        task = conn.execute(
            """
            UPDATE agent.approval_tasks SET status=%s,decided_by=%s,decision_payload=%s,
              decided_at=CASE WHEN %s THEN expires_at ELSE clock_timestamp() END
            WHERE job_id=%s AND tenant_id=%s AND status='PENDING' RETURNING id
            """,
            (status, actor, Jsonb(payload), expired, x.event.job_id, x.tenant),
        ).fetchone()
        if task is None:
            return None
        conn.execute(
            "UPDATE agent.execution_jobs SET status='RESUMING' WHERE id=%s", (x.event.job_id,)
        )
        conn.execute(
            """
            INSERT INTO agent.outbox_events(id,tenant_id,job_id,queue,event_type,payload)
            VALUES(%s,%s,%s,'agent-requests','resume',%s)
            """,
            (event.event_id, x.tenant, event.job_id, Jsonb(event.model_dump(mode="json"))),
        )
    return event


def test_real_worker_yields_capacity_and_restarts_from_approved_checkpoint(approval_job):
    a = approval_job
    x = a.execution
    store, run = a.compose()
    assert len(deliver(store, run, x.event, x.event)) == 2
    assert x.job()["status"] == "WAITING_APPROVAL"
    assert x.job()["lease_token"] is x.job()["worker_id"] is x.job()["lease_expires_at"] is None
    assert x.storage.reads == 1 and not x.result() and not x.events("done")
    initial, pending = a.steps()
    (task,) = a.tasks()
    assert initial["status"] == "COMPLETED"
    assert pending["status"] == "WAITING_APPROVAL" and pending["output_payload"] is None
    assert pending["input_payload"]["_agent_approval"]["task_id"] == str(task["id"])
    assert (task["status"], task["tenant_id"], task["eligible_user_ids"]) == (
        "PENDING",
        x.tenant,
        [x.tenant],
    )
    assert store.recover_expired() == 0

    resume = fixture_decision(a)
    assert fixture_decision(a) is None and len(x.events("resume")) == 1
    restarted, run = a.compose()
    assert len(deliver(restarted, run, resume, resume)) == 2
    assert x.storage.reads == 2 and x.job()["pinned"] == a.pinned
    first, approved, last = a.steps()
    assert first == initial and approved["id"] == pending["id"]
    assert approved["fencing_token"] == last["fencing_token"] == 2
    assert approved["output_payload"]["outcome"] == "approved"
    (result,) = x.result()
    assert result["result_payload"]["approved"] is True
    assert result["import_status"] == "not_applicable" and result["result_sha256"] is None
    assert len(x.events("done")) == 1 and len(a.tasks()) == 1


@pytest.mark.parametrize(
    "case",
    [
        "rejected",
        "expired",
        "wrong-link",
        "unbound",
        "wrong-user",
        "bad-binding",
        "missing-checkpoint",
        "foreign-envelope",
    ],
)
def test_invalid_durable_decisions_do_not_claim_or_run(approval_job, case):
    a = approval_job
    x = a.execution
    store, run = a.compose()
    deliver(store, run, x.event)
    options = {}
    if case == "rejected":
        options["status"] = "REJECTED"
    elif case == "expired":
        options["expired"] = True
    elif case == "wrong-link":
        options["link"] = "different"
    elif case == "unbound":
        options["link"] = "missing"
    elif case == "wrong-user":
        actor = uuid4().int % 2_000_000_000 + 1
        x.sql("INSERT INTO public.users VALUES (%s)", actor)
        options["actor"] = actor
    resume = fixture_decision(a, **options)
    if case == "bad-binding":
        x.sql(
            "UPDATE agent.execution_steps SET input_payload='{}' "
            "WHERE job_id=%s AND step_id='review'",
            x.event.job_id,
        )
    elif case == "missing-checkpoint":
        x.sql(
            "DELETE FROM agent.execution_steps WHERE job_id=%s AND step_id='review'", x.event.job_id
        )
    elif case == "foreign-envelope":
        resume = SharedEvent(event_id=resume.event_id, job_id=uuid4(), type="resume")
    assert deliver(store, run, resume) == []
    assert x.job()["attempt"] == 1 and x.job()["status"] == "RESUMING"
    assert x.storage.reads == 1 and not x.result() and not x.events("done")


@pytest.mark.parametrize(
    ("provider_pins", "fingerprint", "claimed"),
    [
        (True, "a" * 64, True),
        (True, None, False),
        (True, "not-a-digest", False),
        (False, "a" * 64, False),
    ],
)
def test_provider_pinned_approval_checkpoint_claims_only_with_its_fingerprint(
    approval_job, provider_pins, fingerprint, claimed
):
    # Jobs with exact model and prompt pins checkpoint a provider binding fingerprint;
    # the resume claim accepts it only when the job is provider-pinned and it is well
    # formed. The runner re-verifies the fingerprint against the pinned rows.
    a = approval_job
    x = a.execution
    store, run = a.compose()
    deliver(store, run, x.event)
    resume = fixture_decision(a)
    if provider_pins:
        model = {
            "row_id": str(uuid4()),
            "alias": "lab",
            "version": 1,
            "provider": "fixture",
            "model_id": "fixture-a",
            "max_tokens_limit": None,
            "tenant_id": x.tenant,
        }
        x.sql(
            "UPDATE agent.execution_jobs SET pinned=jsonb_set(pinned,'{models}',%s) WHERE id=%s",
            Jsonb({"lab": model}),
            x.event.job_id,
        )
    if fingerprint is not None:
        x.sql(
            "UPDATE agent.execution_steps SET input_payload=jsonb_set(input_payload,"
            "'{_agent_worker_checkpoint,provider_binding_sha256}',%s) "
            "WHERE job_id=%s AND step_id='review'",
            Jsonb(fingerprint),
            x.event.job_id,
        )
    decision = store.claim_event(resume, 60)
    assert (decision.job is not None) is claimed
    assert x.job()["status"] == ("RUNNING" if claimed else "RESUMING")


def test_disabled_store_cannot_claim_approval_workflow(approval_job):
    a = approval_job
    x = a.execution
    assert not build_registry(include_catalog=True).has(*HUMAN_APPROVAL)
    assert not x.store.claim_event(x.event, 60).acknowledge
    assert x.job()["attempt"] == 0 and not a.tasks()


def test_tenant_scope_and_expired_worker_cannot_suspend(approval_job):
    a = approval_job
    x = a.execution
    store, run = a.compose()
    claim = store.claim_event(x.event, 60).job
    x.expire()
    with pytest.raises(WorkflowExecutionError, match="lost its claim"):
        asyncio.run(run(claim))
    assert not a.tasks() and not a.steps()
    assert store.recover_expired() == 1
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    deliver(store, run, retry)
    with connect(x.worker_dsn) as conn:
        conn.execute("SELECT set_config('app.current_tenant_id', '2147483647', true)")
        assert (
            conn.execute(
                "SELECT id FROM agent.approval_tasks WHERE job_id=%s", (x.event.job_id,)
            ).fetchone()
            is None
        )


def test_interruption_before_and_during_resume_reuses_saved_outputs(approval_job, monkeypatch):
    a = approval_job
    x = a.execution
    store, run = a.compose()
    claim = store.claim_event(x.event, 60).job
    original = store.suspend_for_approval

    def interrupt(*args, **kwargs):
        raise RuntimeError("fixture interruption before suspension")

    monkeypatch.setattr(store, "suspend_for_approval", interrupt)
    with pytest.raises(RuntimeError, match="before suspension"):
        asyncio.run(run(claim))
    assert x.storage.reads == 1 and len(a.steps()) == 1 and not a.tasks()
    monkeypatch.setattr(store, "suspend_for_approval", original)
    x.expire()
    assert store.recover_expired() == 1
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    deliver(store, run, retry)
    assert x.storage.reads == 1 and x.job()["status"] == "WAITING_APPROVAL"
    x.sql("UPDATE agent.execution_jobs SET max_attempts=6 WHERE id=%s", x.event.job_id)
    resume = fixture_decision(a)
    interrupted = store.claim_event(resume, 60).job
    assert interrupted is not None
    # Lose the claim after durable resume delivery but before the waiting row is promoted.
    x.expire()
    assert store.recover_expired() == 1
    resume_retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    restarted, run = a.compose()
    resumed = restarted.claim_event(resume_retry, 60).job
    assert resumed
    result = asyncio.run(run(resumed))
    assert result["approved"] and x.storage.reads == 2
    # Lose it again after the approved step and downstream outputs are durable.
    x.expire()
    assert resumed.fencing_token == 4 and not restarted.complete(resumed, result)
    assert restarted.recover_expired() == 1
    final_retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    deliver(restarted, run, final_retry, resume)
    assert x.storage.reads == 2 and len(x.result()) == len(x.events("done")) == len(a.tasks()) == 1


def test_concurrent_fixture_decisions_bind_only_the_winner(approval_job):
    a = approval_job
    x = a.execution
    store, run = a.compose()
    deliver(store, run, x.event)
    with ThreadPoolExecutor(max_workers=2) as pool:
        decisions = [pool.submit(fixture_decision, a) for _ in range(2)]
        (winner,) = [event for decision in decisions if (event := decision.result()) is not None]
    (task,) = a.tasks()
    assert task["decision_payload"]["resume_event_id"] == str(winner.event_id)
    assert len(x.events("resume")) == 1
    assert len(deliver(store, run, winner, winner)) == 2
    assert len(x.result()) == len(x.events("done")) == 1


def test_recovery_rejects_corrupted_approved_output(approval_job):
    a = approval_job
    x = a.execution
    store, run = a.compose()
    deliver(store, run, x.event)
    resume = fixture_decision(a)
    claimed = store.claim_event(resume, 60).job
    assert asyncio.run(run(claimed))["approved"]
    x.sql(
        """
        UPDATE agent.execution_steps SET output_payload='{"approved":false}'
        WHERE job_id=%s AND step_id='review'
        """,
        x.event.job_id,
    )
    x.expire()
    assert store.recover_expired() == 1
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    claimed = store.claim_event(retry, 60).job
    with pytest.raises(WorkflowSpecError, match="checkpoint does not match"):
        asyncio.run(run(claimed))
    # Leave no running lease in the shared regression database.
    store.fail(claimed, "synthetic corrupt checkpoint")
    assert x.storage.reads == 2 and x.result()[0]["outcome"] == "FAILED"


def test_consumed_resume_cannot_recreate_deleted_approval(approval_job):
    a = approval_job
    x = a.execution
    store, run = a.compose()
    deliver(store, run, x.event)
    resume = fixture_decision(a)
    assert store.claim_event(resume, 60).job is not None
    x.sql("DELETE FROM agent.approval_tasks WHERE job_id=%s", x.event.job_id)
    x.sql("DELETE FROM agent.execution_steps WHERE job_id=%s AND step_id='review'", x.event.job_id)
    x.expire()
    assert store.recover_expired() == 1
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    assert not deliver(store, run, retry)
    assert not a.tasks() and len(a.steps()) == 1 and x.storage.reads == 1


def test_suspension_transaction_rolls_back_task_and_waiting_checkpoint(approval_job):
    class TestStore(SharedPostgresJobStore):
        @contextmanager
        def _transaction(self, tenant=None):
            with super()._transaction(tenant) as conn:

                class Fault:
                    def execute(self, query, *args, **kwargs):
                        result = conn.execute(query, *args, **kwargs)
                        if "SET status='WAITING_APPROVAL'" in query:
                            raise RuntimeError("fixture failure after waiting state update")
                        return result

                yield Fault()

    a = approval_job
    x = a.execution
    store, run = a.compose(TestStore)
    job = store.claim_event(x.event, 60).job
    with pytest.raises(RuntimeError, match="waiting state update"):
        asyncio.run(run(job))
    assert not a.tasks()
    (before,) = a.steps()
    assert before["status"] == "COMPLETED"
    assert x.job()["status"] == "RUNNING" and x.job()["lease_token"] == job.lease_token
    assert not x.result() and not x.events("done")
    x.expire()
    store, run = a.compose()
    assert store.recover_expired() == 1
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    deliver(store, run, retry)
    assert x.storage.reads == 1 and len(a.tasks()) == 1


@pytest.mark.parametrize(
    "config",
    [
        {"eligible_roles": [], "eligible_user_ids": []},
        {"eligible_user_ids": [True]},
        {"on_rejection": "continue_with_flag"},
        {"on_expiry": "halt_job"},
    ],
)
def test_invalid_or_unapproved_config_fails_closed(config):
    with pytest.raises(ToolConfigError):
        HumanApprovalTool.validate_config(config)


def test_workflow_cannot_supply_recorded_decision():
    tool = HumanApprovalTool()
    with pytest.raises(ToolInputError, match="own approval decision"):
        asyncio.run(
            tool.invoke(
                {},
                {"summary": "Review", "recorded_decision": {"decision": "approved"}},
                ToolContext(job_id=str(uuid4()), tenant_id=1, step_id="review"),
            )
        )
