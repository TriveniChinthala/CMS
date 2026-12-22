"""Gated integration test for PostgresJobStore.

Skips automatically when TEST_DATABASE_URL is not set, so the offline
suite stays green and no psycopg import is attempted at collection time.
"""

from __future__ import annotations

import os
import uuid

import pytest

DSN = os.getenv("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DSN, reason="TEST_DATABASE_URL not set")


def test_postgres_job_roundtrip():
    from mlr_backend.core.pg import make_pool
    from mlr_backend.core.pg_job_store import PostgresJobStore
    from mlr_backend.core.enums import JobStatus, MaterialType

    pool = make_pool(DSN)
    try:
        store = PostgresJobStore(pool)
        store.init_db()
        rid = uuid.uuid4().hex
        store.create_job(rid, MaterialType.DETAIL_AID, "doc.pdf")
        store.set_progress(rid, 1, 3)
        store.save_report(rid, {"overall_status": "PASS", "token_usage": {"total": 5}})
        job = store.get_job(rid)
        assert job is not None
        assert job.status == JobStatus.COMPLETED.value
        assert job.report["overall_status"] == "PASS"

        # A second job exercised through set_status + list_jobs.
        rid2 = uuid.uuid4().hex
        store.create_job(rid2, MaterialType.WEBPAGE, "doc2.pdf")
        store.set_status(rid2, JobStatus.FAILED, error="boom")
        failed = store.get_job(rid2)
        assert failed is not None and failed.status == JobStatus.FAILED.value
        assert failed.error == "boom"
        ids = {j.review_id for j in store.list_jobs()}
        assert {rid, rid2} <= ids
        assert store.get_job("does-not-exist") is None
    finally:
        pool.close()


def test_postgres_audit_append_and_verify():
    from mlr_backend.core.pg import make_pool
    from mlr_backend.audit.store import PostgresAuditStore

    pool = make_pool(DSN)
    try:
        audit = PostgresAuditStore(pool)
        audit.init_db()
        import uuid as _uuid
        rid = _uuid.uuid4().hex
        audit.record(rid, "review_created", {"doc": "a.pdf"})
        audit.record(rid, "review_completed", {"status": "PASS"})
        evs = audit.events(rid)
        assert [e["event_type"] for e in evs] == ["review_created", "review_completed"]
        # The hash chain verifies intact.
        assert audit.verify(rid) is True
    finally:
        pool.close()
