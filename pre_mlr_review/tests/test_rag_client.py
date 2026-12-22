"""Tests for the retrieve-only RagClient (against rag-builder's /v1/retrieve)."""

from __future__ import annotations

import json

import httpx

from mlr_backend.core.enums import SourceDoc
from mlr_backend.rag.client import (
    EvidenceChunk,
    RagAuthenticationError,
    RagClient,
    RagRetrievalTimeout,
)


def _capturing_transport(captured: dict, payload: dict, status: int = 200):
    def handler(request: httpx.Request) -> httpx.Response:
        captured["method"] = request.method
        captured["url"] = str(request.url)
        if request.content:
            captured["body"] = json.loads(request.content)
        return httpx.Response(status, json=payload)

    return httpx.MockTransport(handler)


async def test_retrieve_maps_results_to_evidence_chunks() -> None:
    payload = {
        "results": [
            {
                "text": "Median PFS was 12.3 months",
                "doc_name": "CSR-001",
                "page": 14,
                "score": 0.81,
                "section_name": "Efficacy",
            }
        ]
    }
    captured: dict = {}
    client = RagClient(
        "http://rag.test",
        "MlrSourceDocs",
        5,
        transport=_capturing_transport(captured, payload),
    )

    chunks = await client.retrieve("median PFS", SourceDoc.CSR)

    assert len(chunks) == 1
    c = chunks[0]
    assert isinstance(c, EvidenceChunk)
    assert c.text == "Median PFS was 12.3 months"
    assert c.doc_name == "CSR-001"
    assert c.page == 14
    assert c.score == 0.81
    assert c.section_name == "Efficacy"

    assert captured["method"] == "POST"
    assert captured["url"].endswith("/v1/retrieve")
    assert captured["body"]["text"] == "median PFS"
    assert captured["body"]["top_k"] == 5


async def test_source_doc_uses_its_dedicated_collection() -> None:
    captured: dict = {}
    client = RagClient(
        "http://rag.test",
        "MlrDefault",
        5,
        collections={SourceDoc.LABEL: "MlrLabel"},
        transport=_capturing_transport(captured, {"results": []}),
    )

    await client.retrieve("label indication", SourceDoc.LABEL)

    assert captured["body"]["filters"]["collection_name"] == "MlrLabel"
    assert "category" not in captured["body"]["filters"]


async def test_unmapped_source_falls_back_to_default_collection() -> None:
    captured: dict = {}
    client = RagClient(
        "http://rag.test",
        "MlrDefault",
        5,
        collections={SourceDoc.CSR: "MlrCsr"},
        transport=_capturing_transport(captured, {"results": []}),
    )

    await client.retrieve("anything", SourceDoc.NONE)

    assert captured["body"]["filters"]["collection_name"] == "MlrDefault"
    assert "category" not in captured["body"]["filters"]


async def test_top_k_override_is_sent() -> None:
    captured: dict = {}
    client = RagClient(
        "http://rag.test",
        "MlrSourceDocs",
        5,
        transport=_capturing_transport(captured, {"results": []}),
    )

    await client.retrieve("q", SourceDoc.CSR, top_k=3)

    assert captured["body"]["top_k"] == 3


async def test_empty_results_returns_empty_list() -> None:
    client = RagClient(
        "http://rag.test",
        "MlrSourceDocs",
        5,
        transport=_capturing_transport({}, {"results": []}),
    )

    assert await client.retrieve("q", SourceDoc.CSR) == []


async def test_retrieve_resolves_original_filename() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/documents":
            return httpx.Response(
                200,
                json=[
                    {
                        "document_name": "abc123.pdf",
                        "original_file_name": "NEUROVIA_ApprovedLabel.pdf",
                    }
                ],
            )
        return httpx.Response(
            200,
            json={"results": [{"text": "x", "doc_name": "abc123.pdf", "score": 0.5}]},
        )

    client = RagClient(
        "http://rag.test", "MlrLabel", 5, transport=httpx.MockTransport(handler)
    )

    chunks = await client.retrieve("indication", SourceDoc.LABEL)

    assert chunks[0].doc_name == "NEUROVIA_ApprovedLabel.pdf"


async def test_retrieve_keeps_stored_name_when_unresolved() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/documents":
            return httpx.Response(200, json=[])
        return httpx.Response(
            200,
            json={"results": [{"text": "x", "doc_name": "zzz.pdf", "score": 0.5}]},
        )

    client = RagClient(
        "http://rag.test", "MlrLabel", 5, transport=httpx.MockTransport(handler)
    )

    chunks = await client.retrieve("indication", SourceDoc.LABEL)

    assert chunks[0].doc_name == "zzz.pdf"


async def test_retrieve_truncates_oversized_query() -> None:
    captured: dict = {}
    client = RagClient(
        "http://rag.test",
        "MlrLabel",
        5,
        transport=_capturing_transport(captured, {"results": []}),
    )

    await client.retrieve("x " * 3000, SourceDoc.LABEL)  # ~6000 chars

    assert len(captured["body"]["text"]) <= 2048


async def test_health_true_on_200_false_on_500() -> None:
    ok = RagClient(
        "http://rag.test", "c", 5, transport=_capturing_transport({}, {}, 200)
    )
    bad = RagClient(
        "http://rag.test", "c", 5, transport=_capturing_transport({}, {}, 500)
    )

    assert await ok.health() is True
    assert await bad.health() is False


async def test_name_map_pages_through_the_whole_document_list() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/documents":
            offset = int(request.url.params.get("offset", 0))
            limit = int(request.url.params.get("limit", 100))
            docs = [{"document_name": f"d{i}.pdf", "original_file_name": f"Doc {i}.pdf"} for i in range(600)]
            return httpx.Response(200, json=docs[offset:offset + limit])
        return httpx.Response(200, json={"results": [{"text": "x", "doc_name": "d555.pdf", "score": 0.5}]})

    client = RagClient("http://rag.test", "MlrLabel", 5, transport=httpx.MockTransport(handler))

    chunks = await client.retrieve("indication", SourceDoc.LABEL)

    assert chunks[0].doc_name == "Doc 555.pdf"  # beyond the first page


async def test_name_map_refreshes_when_a_new_document_appears(monkeypatch) -> None:
    import mlr_backend.rag.client as rag_client

    monkeypatch.setattr(rag_client, "_NAME_MAP_REFRESH_SECONDS", 0.0)
    listed: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/documents":
            return httpx.Response(200, json=listed)
        return httpx.Response(200, json={"results": [{"text": "x", "doc_name": "new.pdf", "score": 0.5}]})

    client = RagClient("http://rag.test", "MlrLabel", 5, transport=httpx.MockTransport(handler))
    assert (await client.retrieve("q", SourceDoc.LABEL))[0].doc_name == "new.pdf"

    listed.append({"document_name": "new.pdf", "original_file_name": "Uploaded Later.pdf"})
    assert (await client.retrieve("q", SourceDoc.LABEL))[0].doc_name == "Uploaded Later.pdf"


async def test_ikm_authentication_repository_and_pdf_metadata_are_preserved() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path == "/api/v1/auth/token":
            assert json.loads(request.content) == {"user_id": "user", "password": "secret"}
            return httpx.Response(200, json={"access_token": "token", "expires_in": 3600})
        if request.url.path == "/api/v1/documents":
            assert request.url.params["repository_id"] == "repo-id"
            return httpx.Response(200, json=[])
        assert request.headers["Authorization"] == "Bearer token"
        return httpx.Response(200, json={"results": [{
            "text": "PDF evidence", "doc_name": "uuid.pdf",
            "document_name": "Guideline.pdf", "page": 4, "page_end": 5,
            "score": 0.91, "section_name": "Colours", "document_id": "doc-id",
            "repository_id": "repo-id", "chunk_id": "chunk-id",
            "citation_text": "Guideline.pdf | Page 4", "citation_anchor": {"line": 8},
            "line_range": "8-12",
        }]})

    client = RagClient("https://ikm-api.test", "ignored", 3, auth_user="user",
                       auth_password="secret", repository_id="repo-id",
                       transport=httpx.MockTransport(handler))
    chunks = await client.retrieve("colour guidance", SourceDoc.BRAND_GUIDELINES)

    retrieve = next(req for req in seen if req.url.path == "/api/v1/retrieve")
    assert json.loads(retrieve.content)["repository_id"] == "repo-id"
    chunk = chunks[0]
    assert (chunk.doc_name, chunk.document_id, chunk.repository_id, chunk.chunk_id) == (
        "Guideline.pdf", "doc-id", "repo-id", "chunk-id")
    assert (chunk.page, chunk.page_end, chunk.line_range) == (4, 5, "8-12")
    assert chunk.citation_text and chunk.citation_anchor == {"line": 8}


async def test_expired_token_is_refreshed_once_for_retrieval() -> None:
    auth_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal auth_calls
        if request.url.path == "/api/v1/auth/token":
            auth_calls += 1
            return httpx.Response(200, json={"access_token": f"token-{auth_calls}", "expires_in": 0})
        if request.url.path == "/api/v1/documents":
            return httpx.Response(200, json=[])
        return httpx.Response(200, json={"results": []})

    client = RagClient("https://ikm-api.test", "c", 1, auth_user="u", auth_password="p",
                       transport=httpx.MockTransport(handler))
    await client.retrieve("q", SourceDoc.CSR)
    await client.retrieve("q", SourceDoc.CSR)
    assert auth_calls == 2


async def test_auth_and_timeout_failures_are_not_empty_evidence() -> None:
    auth = RagClient("https://ikm-api.test", "c", 1, auth_user="u", auth_password="p",
                     transport=_capturing_transport({}, {"detail": "no"}, 401))
    try:
        await auth.retrieve("q", SourceDoc.CSR)
    except RagAuthenticationError:
        pass
    else:
        raise AssertionError("authentication failure must not become []")

    def timeout_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/documents":
            return httpx.Response(200, json=[])
        raise httpx.ReadTimeout("slow", request=request)

    slow = RagClient("https://ikm-api.test", "c", 1, transport=httpx.MockTransport(timeout_handler))
    try:
        await slow.retrieve("q", SourceDoc.CSR)
    except RagRetrievalTimeout:
        pass
    else:
        raise AssertionError("timeout must not become []")
