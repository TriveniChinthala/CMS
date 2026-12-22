"""Tests for reviews of pre-extracted content blocks (POST /reviews/blocks)."""

from __future__ import annotations

import asyncio
import pytest
from fastapi import HTTPException

from mlr_backend import pipeline, worker
from mlr_backend.api import routes
from mlr_backend.api.schemas import BlockIn, BlocksReviewRequest
from mlr_backend.audit.store import InMemoryAuditStore
from mlr_backend.classification.classifier import ClassificationResult
from mlr_backend.classification.product import ProductNames
from mlr_backend.core.enums import JobStatus, MaterialType
from mlr_backend.core.job_store import SqliteJobStore
from mlr_backend.ingestion.pdf_extractor import ContentBlock


class _FakeStore:
    def __init__(self) -> None:
        self.jobs = []

    def create_job(self, review_id, material_type, document_name):
        self.jobs.append((review_id, material_type, document_name))


async def test_create_review_from_blocks_enqueues(monkeypatch) -> None:
    calls = {}

    def fake_enqueue(review_id, pdf_path, material_type, store, services, audit, **kwargs):
        calls["pdf_path"] = pdf_path
        calls["kwargs"] = kwargs

    monkeypatch.setattr(routes, "enqueue_review", fake_enqueue)
    store = _FakeStore()
    body = BlocksReviewRequest(
        document_name="promo.mp4",
        material_type=MaterialType.DETAIL_AID,
        blocks=[BlockIn(text="  Drug X   relieves symptoms  "), BlockIn(text="   ")],
        style_facts=["heading (X 20pt): \"Hi\""],
    )

    resp = await routes.create_review_from_blocks(body, store, "SVC", "AUD")

    assert resp.status == JobStatus.QUEUED.value
    assert store.jobs == [(resp.review_id, MaterialType.DETAIL_AID, "promo.mp4")]
    # Extraction is skipped: no file path, blocks passed straight through.
    assert calls["pdf_path"] == ""
    blocks = calls["kwargs"]["blocks"]
    assert [b.text for b in blocks] == ["Drug X relieves symptoms"]
    assert blocks[0].id == "b0"
    assert calls["kwargs"]["document_name"] == "promo.mp4"
    assert calls["kwargs"]["style_facts"] == ["heading (X 20pt): \"Hi\""]


async def test_create_review_from_blocks_rejects_all_empty() -> None:
    body = BlocksReviewRequest(
        document_name="promo.mp4",
        material_type=MaterialType.DETAIL_AID,
        blocks=[BlockIn(text="   ")],
    )

    with pytest.raises(HTTPException) as exc:
        await routes.create_review_from_blocks(body, _FakeStore(), "SVC", "AUD")

    assert exc.value.status_code == 422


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


async def test_run_review_with_blocks_skips_extraction(monkeypatch, tmp_path) -> None:
    def _boom(path):
        raise AssertionError("extract_blocks must not be called for block reviews")

    monkeypatch.setattr(pipeline, "extract_blocks", _boom)

    async def _fake_classify(blocks, llm, settings):
        assert [b.text for b in blocks] == ["Drug X relieves symptoms"]
        return ClassificationResult(
            material_type=MaterialType.DETAIL_AID, groups={}, product=ProductNames()
        )

    monkeypatch.setattr(pipeline, "classify_document", _fake_classify)
    monkeypatch.setattr(pipeline, "get_agents_for", lambda mt, scope: [])

    store = SqliteJobStore(str(tmp_path / "jobs.db"))
    store.init_db()
    rid = "rev-blocks"
    store.create_job(rid, MaterialType.DETAIL_AID, "promo.mp4")
    audit = InMemoryAuditStore()

    await pipeline.run_review(
        rid, "", MaterialType.DETAIL_AID, store, _Services(), audit,
        blocks=[ContentBlock(id="b0", text="Drug X relieves symptoms", page=1)],
        document_name="promo.mp4",
    )

    job = store.get_job(rid)
    assert job.status == JobStatus.COMPLETED.value
    assert job.report["overall_status"]
    assert [e["event_type"] for e in audit.events(rid)] == [
        "review_created", "review_completed",
    ]


async def test_worker_forwards_blocks_and_document_name(monkeypatch) -> None:
    calls = {}

    async def fake_run_review(
        review_id, pdf_path, material_type, store, services, audit,
        scope=None, triggered_by=None, blocks=None, document_name=None,
        style_facts=None,
    ):
        calls["blocks"] = blocks
        calls["document_name"] = document_name

    monkeypatch.setattr(worker, "run_review", fake_run_review)
    blocks = [ContentBlock(id="b0", text="Drug X relieves symptoms", page=1)]

    worker.enqueue_review(
        "r9", "", MaterialType.DETAIL_AID, "S", "SVC", "AUD",
        blocks=blocks, document_name="promo.mp4",
    )
    await asyncio.gather(*list(worker._BACKGROUND_TASKS))

    assert calls["blocks"] is blocks
    assert calls["document_name"] == "promo.mp4"
