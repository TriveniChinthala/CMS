from __future__ import annotations

from mlr_backend.core.config import Settings


def test_yaml_supplies_default(monkeypatch, tmp_path):
    """YAML is the lowest-priority source; without env or .env, it wins."""
    monkeypatch.delenv("RAG_TOP_K", raising=False)
    # Point env_file at a nonexistent path so the real .env doesn't load.
    s = Settings(_env_file=str(tmp_path / ".env.absent"))  # type: ignore[call-arg]
    assert s.rag_top_k == 3  # value from config/settings.yaml


def test_os_env_overrides_yaml(monkeypatch, tmp_path):
    monkeypatch.setenv("RAG_TOP_K", "9")
    s = Settings(_env_file=str(tmp_path / ".env.absent"))  # type: ignore[call-arg]
    assert s.rag_top_k == 9
