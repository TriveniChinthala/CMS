"""Tests for the background worker bridge."""

from __future__ import annotations

import asyncio

from mlr_backend import worker
from mlr_backend.core.enums import MaterialType, ReviewScope


def _record_run_review(monkeypatch) -> dict:
    """Replace worker.run_review with a fake that records its call."""
    calls: dict = {}

    async def fake_run_review(
        review_id, pdf_path, material_type, store, services, audit,
        scope=ReviewScope.ALL, triggered_by=None, blocks=None, document_name=None,
        style_facts=None,
    ):
        calls["args"] = (
            review_id, pdf_path, material_type, store, services, audit, scope,
        )
        calls["triggered_by"] = triggered_by

    monkeypatch.setattr(worker, "run_review", fake_run_review)
    return calls


async def test_process_delegates_to_run_review(monkeypatch) -> None:
    calls = _record_run_review(monkeypatch)

    await worker._process(
        "r1", "doc.pdf", MaterialType.WEBPAGE, "S", "SVC", "AUD"
    )

    assert calls["args"] == (
        "r1", "doc.pdf", MaterialType.WEBPAGE, "S", "SVC", "AUD", ReviewScope.ALL,
    )


async def test_enqueue_review_runs_in_background(monkeypatch) -> None:
    calls = _record_run_review(monkeypatch)

    result = worker.enqueue_review(
        "r2", "doc.pdf", MaterialType.DETAIL_AID, "S", "SVC", "AUD"
    )

    # Returns immediately without awaiting the work.
    assert result is None
    assert "args" not in calls

    # Let the scheduled background task run to completion.
    await asyncio.gather(*list(worker._BACKGROUND_TASKS))

    assert calls["args"] == (
        "r2", "doc.pdf", MaterialType.DETAIL_AID, "S", "SVC", "AUD", ReviewScope.ALL,
    )


async def test_enqueue_review_forwards_scope_and_user(monkeypatch) -> None:
    calls = _record_run_review(monkeypatch)

    worker.enqueue_review(
        "r3", "doc.pdf", MaterialType.DETAIL_AID, "S", "SVC", "AUD",
        scope=ReviewScope.REGULATORY, triggered_by={"id": "u1", "name": "Dr X"},
    )
    await asyncio.gather(*list(worker._BACKGROUND_TASKS))

    assert calls["args"][6] == ReviewScope.REGULATORY
    assert calls["triggered_by"] == {"id": "u1", "name": "Dr X"}
