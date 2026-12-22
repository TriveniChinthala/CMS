"""Tests for Settings."""

from __future__ import annotations

from mlr_backend.core.config import Settings


def test_ikm_builder_environment_aliases(monkeypatch) -> None:
    monkeypatch.setenv("RAG_BUILDER_BASE_URL", "https://ikm.example")
    monkeypatch.setenv("RAG_BUILDER_USERNAME", "test-user")
    monkeypatch.setenv("RAG_BUILDER_PASSWORD", "test-password")
    monkeypatch.setenv("RAG_BUILDER_REPOSITORY_ID", "repo-id")
    settings = Settings(_env_file=None)
    assert settings.rag_base_url == "https://ikm.example"
    assert settings.rag_auth_user == "test-user"
    assert settings.rag_auth_password == "test-password"
    assert settings.rag_repository_id == "repo-id"
from mlr_backend.core.enums import SourceDoc


def test_rag_collections_maps_each_source_doc() -> None:
    settings = Settings(
        rag_collection_csr="C",
        rag_collection_label="L",
        rag_collection_claims="CL",
        rag_collection_literature="LIT",
        rag_collection_brand_guidelines="BG",
    )

    assert settings.rag_collections() == {
        SourceDoc.CSR: "C",
        SourceDoc.LABEL: "L",
        SourceDoc.CLAIMS: "CL",
        SourceDoc.LITERATURE: "LIT",
        SourceDoc.BRAND_GUIDELINES: "BG",
        SourceDoc.REGULATIONS: settings.rag_collection_regulations,
        SourceDoc.PRIVACY_POLICY: settings.rag_collection_privacy_policy,
        SourceDoc.IP_RIGHTS: settings.rag_collection_ip_rights,
        SourceDoc.RIGHTS: settings.rag_collection_rights,
    }
    # NONE is intentionally absent -> client falls back to the default collection.
    assert SourceDoc.NONE not in settings.rag_collections()
