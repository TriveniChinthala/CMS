"""Shared test fixtures: offline fakes for the LLM and RAG clients.

These let the full pipeline run deterministically without network access.
"""

from __future__ import annotations

import pytest

from mlr_backend.core.enums import SourceDoc
from mlr_backend.rag.client import EvidenceChunk


class FakeLLMClient:
    """LLMClient returning canned responses (set ``self.response``)."""

    def __init__(self, response: str = "{}") -> None:
        self.response = response

    async def complete(
        self,
        system: str,
        user: str,
        *,
        json_mode: bool = False,
        temperature: float = 0.0,
        seed: int | None = None,
    ) -> str:
        return self.response


class FakeRagClient:
    """RagClient returning canned evidence (set ``self.chunks``)."""

    def __init__(self, chunks: list[EvidenceChunk] | None = None) -> None:
        self.chunks = chunks or []

    async def retrieve(
        self, query: str, source_doc: SourceDoc, *, top_k: int | None = None
    ) -> list[EvidenceChunk]:
        return self.chunks

    async def health(self) -> bool:
        return True


@pytest.fixture
def fake_llm() -> FakeLLMClient:
    return FakeLLMClient()


@pytest.fixture
def fake_rag() -> FakeRagClient:
    return FakeRagClient()
