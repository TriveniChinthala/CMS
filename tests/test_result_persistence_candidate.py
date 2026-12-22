import asyncio

import pytest

from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.bootstrap import build_registry
from agent_studio.contracts.result_checksum import (
    RESULT_CHECKSUM_ALGORITHM,
    canonical_result_sha256,
)
from agent_studio.contracts.shared_worker import SharedEvent
from agent_studio.worker.result_persistence_candidate import IsolatedResultHashStore
from agent_studio.worker.shared_execution import build_shared_job_runner, process_shared_next
from tests.test_shared_postgres_worker import ControlledQueue
from tests.test_shared_postgres_worker import execution as execution


class AbortAfterOutbox(IsolatedResultHashStore):
    @staticmethod
    def _event(conn, tenant, job_id, event_type, delay=0):
        SharedPostgresJobStore._event(conn, tenant, job_id, event_type, delay)
        raise RuntimeError("synthetic failure after response outbox write")


@pytest.fixture
def checksum_execution(execution):
    if not execution.sql(
        """SELECT 1 FROM information_schema.columns
           WHERE table_schema='agent' AND table_name='execution_results'
             AND column_name='result_hash_algorithm'"""
    ):
        pytest.skip("Requires the isolated CMS D04 proposal fixture")
    return execution


def test_checksum_commit_recovers_existing_checkpoint_and_deduplicates(checksum_execution):
    x = checksum_execution
    store = IsolatedResultHashStore(x.worker_dsn, "d04-candidate", isolated_test=True)
    run = build_shared_job_runner(store, build_registry(include_transport_pdf_v2=True), x.storage)
    first = store.claim_event(x.event, 60).job
    assert first
    expected = asyncio.run(run(first))
    assert not x.result() and x.storage.reads == 1
    x.expire()
    assert store.recover_expired() >= 1
    retry = SharedEvent.model_validate(x.events("start")[-1]["payload"])
    assert not store.complete(first, expected)
    queue = ControlledQueue(retry.model_dump_json(), retry.model_dump_json())
    for _ in range(2):
        assert asyncio.run(process_shared_next(store, queue, run))
    (stored,) = x.sql(
        """SELECT result_payload, result_sha256, result_hash_algorithm, import_status
           FROM agent.execution_results WHERE job_id=%s""",
        x.event.job_id,
    )
    assert stored["result_payload"] == expected
    assert stored["result_sha256"] == canonical_result_sha256(expected)
    assert stored["result_hash_algorithm"] == RESULT_CHECKSUM_ALGORITHM
    # A checksummed result may enter reviewer-confirmed import; it is never imported here.
    assert stored["import_status"] == "pending"
    assert len(x.events("done")) == 1 and x.storage.reads == 1


def test_checksum_result_and_outbox_commit_or_roll_back_together(checksum_execution):
    x = checksum_execution
    fault = AbortAfterOutbox(x.worker_dsn, "d04-fault", isolated_test=True)
    job = fault.claim_event(x.event, 60).job
    assert job
    with pytest.raises(RuntimeError, match="after response outbox"):
        fault.complete(job, {"coordinate": 0.125})
    assert not x.result() and not x.events("done") and x.job()["status"] == "RUNNING"
    store = IsolatedResultHashStore(x.worker_dsn, "d04-fault", isolated_test=True)
    assert store.complete(job, {"coordinate": 0.125})
    assert not store.complete(job, {"coordinate": 0.5})
    assert len(x.result()) == len(x.events("done")) == 1


def test_invalid_payload_does_not_finalize_and_failed_result_has_no_hash(checksum_execution):
    x = checksum_execution
    store = IsolatedResultHashStore(x.worker_dsn, "d04-failed", isolated_test=True)
    job = store.claim_event(x.event, 60).job
    assert job
    with pytest.raises(ValueError):
        store.complete(job, {"coordinate": float("inf")})
    assert not x.result() and not x.events("done")
    assert store.fail(job, "FIXTURE_ERROR")
    (result,) = x.sql(
        """SELECT result_sha256, result_hash_algorithm, import_status
           FROM agent.execution_results WHERE job_id=%s""",
        x.event.job_id,
    )
    assert result == {
        "result_sha256": None,
        "result_hash_algorithm": None,
        "import_status": "not_applicable",
    }
