"""The app should boot even when LLM/agents aren't implemented yet."""

from __future__ import annotations

from fastapi.testclient import TestClient

from mlr_backend.api import main
from mlr_backend.core.config import Settings


def test_app_starts_when_llm_and_agents_unavailable(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(
        main,
        "get_settings",
        lambda: Settings(
            db_path=str(tmp_path / "x.db"), upload_dir=str(tmp_path / "up")
        ),
    )

    def boom_llm(settings):
        raise NotImplementedError

    def boom_agents():
        raise NotImplementedError

    monkeypatch.setattr(main, "build_llm_client", boom_llm)
    monkeypatch.setattr(main, "load_all_agents", boom_agents)

    with TestClient(main.create_app()) as client:
        resp = client.get("/health")
        assert resp.status_code == 200
        assert resp.json()["llm_ok"] is False
