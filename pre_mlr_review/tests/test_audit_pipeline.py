"""Pipeline-level: audit events + models/triggered_by stamping (offline).

Heavy steps (extraction, classification, agents) are stubbed so the test stays
offline; it verifies the audit log and the new report fields.
"""

from __future__ import annotations

from mlr_backend import pipeline
from mlr_backend.audit.store import InMemoryAuditStore
from mlr_backend.classification.classifier import ClassificationResult
from mlr_backend.classification.product import ProductNames
from mlr_backend.core.enums import JobStatus, MaterialType
from mlr_backend.core.job_store import SqliteJobStore


class _Settings:
    max_concurrent_checks = 2
    llm_model = "big-model"
    check_model = ""
    rag_product_scope = False


class _Services:
    llm = None
    check_llm = None
    rag = None
    settings = _Settings()


async def test_run_review_stamps_models_user_and_audit(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(pipeline, "extract_blocks", lambda path: [])

    async def _fake_classify(blocks, llm, settings):
        return ClassificationResult(
            material_type=MaterialType.DETAIL_AID, groups={}, product=ProductNames()
        )

    monkeypatch.setattr(pipeline, "classify_document", _fake_classify)
    monkeypatch.setattr(pipeline, "get_agents_for", lambda mt, scope: [])

    pdf = tmp_path / "doc.pdf"
    pdf.write_bytes(b"%PDF-1.4")
    store = SqliteJobStore(str(tmp_path / "jobs.db"))
    store.init_db()
    rid = "rev1"
    store.create_job(rid, MaterialType.DETAIL_AID, "doc.pdf")
    audit = InMemoryAuditStore()

    await pipeline.run_review(
        rid, str(pdf), MaterialType.DETAIL_AID, store, _Services(), audit,
        triggered_by={"id": "u1", "name": "Dr X"},
    )

    job = store.get_job(rid)
    assert job.status == JobStatus.COMPLETED.value
    assert job.report["models"]["llm_model"] == "big-model"
    assert job.report["triggered_by"] == {
        "id": "u1", "name": "Dr X", "at": job.report["triggered_by"]["at"],
    }
    assert job.report["triggered_by"]["at"]  # timestamp present
    assert [e["event_type"] for e in audit.events(rid)] == [
        "review_created", "review_completed",
    ]
    assert audit.verify(rid) is True
    assert not pdf.exists()  # target content deleted after the run
