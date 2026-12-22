"""HTTP-level tests for the upload and Veeva review endpoints.

Exercises the route handlers end-to-end via TestClient with the background
review stubbed out (``enqueue_review`` -> no-op), so the handlers' file
handling / job creation / error branches are covered without running a review.
"""

from __future__ import annotations

import io

from fastapi.testclient import TestClient

from mlr_backend.api import main, routes
from mlr_backend.core.config import Settings


def _client(tmp_path, monkeypatch, **overrides) -> TestClient:
    # Hermetic defaults (ignore any local .env Vault/DB config); overrides win.
    params = dict(
        db_path=str(tmp_path / "jobs.db"),
        upload_dir=str(tmp_path / "up"),
        database_url=None,
        vault_dns="",
        vault_user="",
        vault_pwd="",
        vault_session_id="",
    )
    params.update(overrides)
    settings = Settings(**params)
    monkeypatch.setattr(main, "get_settings", lambda: settings)
    # Don't actually run a review; just cover the handler up to enqueue.
    monkeypatch.setattr(routes, "enqueue_review", lambda *a, **k: None)
    return TestClient(main.create_app())


def test_get_classification_audit_endpoint(tmp_path, monkeypatch) -> None:
    from mlr_backend.core.enums import MaterialType
    from mlr_backend.core.job_store import SqliteJobStore
    db_file = tmp_path / "jobs.db"
    store = SqliteJobStore(str(db_file))
    store.init_db()
    review_id = "test_audit_id"
    store.create_job(review_id, MaterialType.DETAIL_AID, "test_doc.pdf")
    store.save_report(review_id, {
        "summary": {"detected_groups": ["efficacy_claim", "safety_information"]},
        "findings": [],
    })
    with _client(tmp_path, monkeypatch) as client:
        resp = client.get(f"/reviews/{review_id}/classification-audit")
        assert resp.status_code == 200
        data = resp.json()
        assert data["review_id"] == review_id
        assert data["classification"]["total_groups"] == 2
        assert "agent_routing" in data


def test_create_review_upload_returns_review_id(tmp_path, monkeypatch) -> None:
    with _client(tmp_path, monkeypatch) as client:
        resp = client.post(
            "/reviews",
            data={"material_type": "detail_aid"},
            files={"file": ("promo.pdf", io.BytesIO(b"%PDF-1.4 fake"), "application/pdf")},
        )
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "queued"
    assert body["review_id"]


