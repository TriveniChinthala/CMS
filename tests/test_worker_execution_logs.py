"""INT-011: Worker telemetry rows for the existing CMS Logs and Usage views.

These checks run without PostgreSQL: they record the statements the shared store issues inside
its fenced transaction. The database-backed transport suites remain the authority for RLS,
grants and fencing and skip unless an isolated loopback fixture is provisioned.
"""

from contextlib import contextmanager
from uuid import UUID, uuid4

import pytest

from agent_studio.adapters import shared_postgres_job_store as module
from agent_studio.adapters.shared_postgres_job_store import (
    _WORKER_LOG_EVENTS,
    SharedPostgresJobStore,
)
from agent_studio.contracts.shared_worker import SharedJob


class _Result:
    def __init__(self, rowcount: int) -> None:
        self.rowcount = rowcount

    def fetchone(self):
        return None


class _Conn:
    def __init__(self, rowcount: int = 1) -> None:
        self.rowcount = rowcount
        self.calls: list[tuple[str, tuple]] = []

    def execute(self, sql: str, params=()):
        self.calls.append((" ".join(sql.split()), tuple(params or ())))
        return _Result(self.rowcount)

    def logs(self) -> list[tuple]:
        return [p for s, p in self.calls if s.startswith("INSERT INTO agent.execution_logs")]


def _job() -> SharedJob:
    return SharedJob(
        job_id=str(uuid4()),
        workflow_id="pdf-claims",
        workflow_version=1,
        inputs={},
        status="running",
        attempts=2,
        result=None,
        error=None,
        tenant_id=7,
        agent_id=uuid4(),
        agent_version_id=uuid4(),
        document_id=None,
        document_version_id=None,
        lease_token=uuid4(),
        fencing_token=3,
        max_attempts=3,
        input_manifest={},
        inputs_ref=None,
        pinned={},
    )


@pytest.fixture
def store(monkeypatch):
    conn = _Conn()
    instance = SharedPostgresJobStore(
        "host=127.0.0.1 port=5432 dbname=cms_agent_unit_test user=worker",
        "worker-1",
        isolated_test=True,
    )

    @contextmanager
    def transaction(tenant=None, *, connection=None):
        yield conn

    monkeypatch.setattr(instance, "_transaction", transaction)
    monkeypatch.setattr(instance, "_lock", lambda c, j: True)
    instance.conn = conn
    return instance


def test_worker_codes_are_bounded_and_never_the_cms_cancellation_marker():
    assert _WORKER_LOG_EVENTS
    for code, (level, message) in _WORKER_LOG_EVENTS.items():
        assert code.startswith("WORKER_") and code != "CANCEL_REQUESTED"
        assert level in {"DEBUG", "INFO", "WARN", "ERROR"} and message


def test_completed_step_records_db_clock_duration_and_a_step_log(store):
    job = _job()
    output = {"claims": ["secret document text"], "input_tokens": 11, "output_tokens": 5}
    assert store.save_checkpoint(job, "extract", 0, "pdf_extract", "2.0.0", {}, output, 1.25)
    step_sql, step_params = store.conn.calls[0]
    assert "clock_timestamp()-%s*interval '1 second',clock_timestamp()" in step_sql
    assert 1.25 in step_params
    [log] = store.conn.logs()
    tenant, job_id, step_id, level, code, _, metadata = log
    assert (tenant, job_id, step_id) == (7, UUID(job.job_id), "extract")
    assert (level, code) == ("INFO", "WORKER_STEP_COMPLETED")
    assert metadata.obj == {
        "tool": "pdf_extract",
        "version": "2.0.0",
        "step_index": 0,
        "duration_ms": 1250,
        "attempt": 2,
        "fencing_token": 3,
    }
    assert "secret" not in repr(log)


def test_skipped_step_and_negative_duration_are_bounded(store):
    assert store.save_checkpoint(_job(), "gate", 1, "condition", "1.0.0", {}, None, -4)
    assert 0.0 in store.conn.calls[0][1]
    [log] = store.conn.logs()
    assert log[4] == "WORKER_STEP_SKIPPED" and log[6].obj["duration_ms"] == 0


def test_rejected_checkpoint_writes_no_log(store):
    store.conn.rowcount = 0
    assert not store.save_checkpoint(_job(), "extract", 0, "pdf_extract", "2.0.0", {}, {}, 1)
    assert store.conn.logs() == []


def test_positional_wrappers_without_duration_still_work(store):
    # Existing transport tests wrap save_checkpoint with *args and no duration.
    assert store.save_checkpoint(_job(), "extract", 0, "pdf_extract", "2.0.0", {}, {})
    assert store.conn.logs()[0][6].obj["duration_ms"] == 0


@pytest.mark.parametrize(
    ("call", "code", "level"),
    [
        (lambda s, j: s.complete(j, {"ok": True}), "WORKER_JOB_COMPLETED", "INFO"),
        (lambda s, j: s.fail(j, "WorkflowExecutionError"), "WORKER_JOB_FAILED", "ERROR"),
        (lambda s, j: s.schedule_retry(j, 2.5), "WORKER_RETRY_SCHEDULED", "WARN"),
    ],
)
def test_job_transitions_log_inside_the_fenced_transaction(store, call, code, level):
    job = _job()
    assert call(store, job)
    [log] = store.conn.logs()
    assert (log[2], log[3], log[4]) == (None, level, code)
    metadata = log[6].obj
    assert metadata["attempt"] == 2 and metadata["fencing_token"] == 3
    if code == "WORKER_JOB_FAILED":
        assert metadata["error_code"] == "WorkflowExecutionError"
    if code == "WORKER_RETRY_SCHEDULED":
        assert metadata["delay_ms"] == 2500 and metadata["max_attempts"] == 3
    if code == "WORKER_JOB_COMPLETED":
        assert "ok" not in metadata and "error_code" not in metadata


def test_lost_lease_transition_writes_no_log(store):
    store.conn.rowcount = 0
    assert not store.fail(_job(), "X")
    assert not store.schedule_retry(_job(), 1)
    assert store.conn.logs() == []


def test_unleased_cancellation_logs_without_cms_marker(store):
    job_id = uuid4()
    assert store._cancel_unleased(store.conn, 7, job_id)
    [log] = store.conn.logs()
    assert log[4] == "WORKER_JOB_CANCELLED" and log[3] == "WARN"
    assert module._WORKER_LOG_EVENTS[log[4]][0] == "WARN"
