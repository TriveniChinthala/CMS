"""Tests for product-scoped retrieval: extraction, discovery, scoped client.

Offline: rag-builder is simulated with ``httpx.MockTransport`` where the real
HTTP body matters, and lightweight fakes elsewhere.
"""

from __future__ import annotations

import json

import httpx
import pytest

from mlr_backend.classification.classifier import _parse_classification_response
from mlr_backend.classification.product import ProductNames, product_from_payload
from mlr_backend.core.enums import SourceDoc
from mlr_backend.rag.client import EvidenceChunk, RagClient
from mlr_backend.rag.scope import ProductScopedRagClient, discover_documents


# ---------------------------------------------------------------------------
# Product extraction (part of the classification response)
# ---------------------------------------------------------------------------


def test_classification_response_includes_product() -> None:
    raw = json.dumps(
        {
            "material_type": "detail_aid",
            "product": {
                "brand_names": ["TRASTUBIO", "trastubio"],
                "molecule_names": ["trastuzumab"],
            },
            "groups": {"efficacy_claim": ["a claim"]},
        }
    )
    _, product, _ = _parse_classification_response(raw)
    assert product.brands == ["TRASTUBIO"]
    assert product.molecules == ["trastuzumab"]
    assert product.all_names() == ["TRASTUBIO", "trastuzumab"]


def test_missing_or_malformed_product_yields_empty_names() -> None:
    _, product, _ = _parse_classification_response(
        json.dumps({"material_type": "webpage", "groups": {}})
    )
    assert product.all_names() == []
    assert product_from_payload("not a dict").all_names() == []
    assert product_from_payload({"brand_names": "TRZ"}).all_names() == []


def test_product_names_merge_dedupes_case_insensitively() -> None:
    merged = ProductNames(brands=["TRASTUBIO"]).merged_with(
        ProductNames(brands=["Trastubio"], molecules=["trastuzumab"])
    )
    assert merged.brands == ["TRASTUBIO"]
    assert merged.molecules == ["trastuzumab"]


# ---------------------------------------------------------------------------
# Document discovery (probe + literal containment)
# ---------------------------------------------------------------------------


class ProbeFakeRag:
    """Fake RagClient exposing only what discovery uses."""

    def __init__(self, pairs_by_source: dict[SourceDoc, list[tuple[str, str]]],
                 failing: set[SourceDoc] | None = None) -> None:
        self.pairs_by_source = pairs_by_source
        self.failing = failing or set()
        self.queries: list[str] = []

    async def probe(self, text: str, source_doc: SourceDoc, *, top_k: int = 10):
        self.queries.append(text)
        if source_doc in self.failing:
            raise httpx.ConnectError("rag down")
        return self.pairs_by_source.get(source_doc, [])


@pytest.mark.asyncio
async def test_discovery_keeps_only_docs_that_literally_mention_the_product():
    rag = ProbeFakeRag(
        {
            SourceDoc.CSR: [
                ("trz_csr.pdf", "TRASTUBIO (trastuzumab) reduced events by 38%"),
                ("gluceran_csr.pdf", "GLUCERAN reduced HbA1c by 1.8%"),
            ],
            SourceDoc.LABEL: [
                ("trz_label.pdf", "Trastuzumab is indicated for HER2+ ..."),
            ],
        }
    )
    allowed = await discover_documents(rag, ["TRASTUBIO", "trastuzumab"])
    assert allowed[SourceDoc.CSR] == {"trz_csr.pdf"}
    assert allowed[SourceDoc.LABEL] == {"trz_label.pdf"}
    # Collections with no mentioning docs end up empty (not unscoped).
    assert allowed[SourceDoc.CLAIMS] == set()
    # The probe query combines all names.
    assert "TRASTUBIO" in rag.queries[0] and "trastuzumab" in rag.queries[0]


@pytest.mark.asyncio
async def test_discovery_failure_leaves_collection_unscoped():
    rag = ProbeFakeRag({}, failing={SourceDoc.CSR})
    allowed = await discover_documents(rag, ["TRASTUBIO"])
    assert allowed[SourceDoc.CSR] is None
    assert allowed[SourceDoc.LABEL] == set()


@pytest.mark.asyncio
async def test_discovery_with_no_names_returns_empty_map():
    rag = ProbeFakeRag({})
    assert await discover_documents(rag, []) == {}
    assert rag.queries == []


# ---------------------------------------------------------------------------
# ProductScopedRagClient delegation
# ---------------------------------------------------------------------------


class RecordingInnerRag:
    def __init__(self) -> None:
        self.calls: list[tuple[str, object]] = []

    async def retrieve(self, query, source_doc, *, top_k=None):
        self.calls.append(("retrieve", source_doc))
        return [EvidenceChunk("unscoped", "d", 1, 0.5)]

    async def retrieve_scoped(self, query, source_doc, allowed_docs, *, top_k=None):
        self.calls.append(("retrieve_scoped", allowed_docs))
        return [EvidenceChunk("scoped", "d", 1, 0.9)]

    async def health(self) -> bool:
        return True


@pytest.mark.asyncio
async def test_scoped_client_routes_by_allowed_set():
    inner = RecordingInnerRag()
    client = ProductScopedRagClient(
        inner,
        {
            SourceDoc.CSR: {"trz_csr.pdf"},
            SourceDoc.LABEL: None,  # discovery failed -> unscoped passthrough
        },
    )
    scoped = await client.retrieve("q", SourceDoc.CSR)
    assert scoped[0].text == "scoped"
    unscoped = await client.retrieve("q", SourceDoc.LABEL)
    assert unscoped[0].text == "unscoped"
    assert inner.calls == [
        ("retrieve_scoped", {"trz_csr.pdf"}),
        ("retrieve", SourceDoc.LABEL),
    ]
    assert await client.health() is True


# ---------------------------------------------------------------------------
# RagClient HTTP behaviour (filters on the wire)
# ---------------------------------------------------------------------------


def _rag_client(handler) -> RagClient:
    return RagClient(
        "http://rag.test",
        "MlrSourceDocs",
        5,
        collections={SourceDoc.CSR: "MlrCsr"},
        transport=httpx.MockTransport(handler),
    )


@pytest.mark.asyncio
async def test_retrieve_scoped_sends_doc_name_filter_and_merges_by_score():
    seen_bodies: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/documents":
            return httpx.Response(200, json=[])
        body = json.loads(request.content)
        seen_bodies.append(body)
        doc = body["filters"]["doc_name"]
        score = 0.9 if doc == "a.pdf" else 0.7
        return httpx.Response(
            200,
            json={"results": [
                {"text": f"chunk-{doc}", "doc_name": doc, "page": 1, "score": score}
            ]},
        )

    client = _rag_client(handler)
    chunks = await client.retrieve_scoped(
        "query", SourceDoc.CSR, {"b.pdf", "a.pdf"}, top_k=5
    )
    assert [b["filters"]["doc_name"] for b in seen_bodies] == ["a.pdf", "b.pdf"]
    assert all(b["filters"]["collection_name"] == "MlrCsr" for b in seen_bodies)
    assert [c.score for c in chunks] == [0.9, 0.7]  # merged, best first


@pytest.mark.asyncio
async def test_retrieve_scoped_with_empty_allowed_set_returns_nothing():
    def handler(request: httpx.Request) -> httpx.Response:  # pragma: no cover
        raise AssertionError("no HTTP call expected")

    client = _rag_client(handler)
    assert await client.retrieve_scoped("q", SourceDoc.CSR, set()) == []


# ---------------------------------------------------------------------------
# Pipeline wiring
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pipeline_scopes_services_when_product_known(monkeypatch):
    from types import SimpleNamespace

    from mlr_backend import pipeline
    from mlr_backend.agents.services import Services

    async def fake_discover(rag, names, *, probe_top_k=10):
        assert names == ["TRASTUBIO"]
        return {SourceDoc.CSR: {"trz_csr.pdf"}}

    monkeypatch.setattr(pipeline, "discover_documents", fake_discover)
    settings = SimpleNamespace(rag_product_scope=True, rag_probe_top_k=10)
    services = Services(llm=object(), rag=RecordingInnerRag(), settings=settings)

    scoped = await pipeline._scope_services_to_product("r1", services, ["TRASTUBIO"])
    assert isinstance(scoped.rag, ProductScopedRagClient)
    assert scoped.llm is services.llm

    # No product -> unscoped; flag off -> unscoped.
    same = await pipeline._scope_services_to_product("r1", services, [])
    assert same is services
    settings.rag_product_scope = False
    same = await pipeline._scope_services_to_product("r1", services, ["TRASTUBIO"])
    assert same is services


@pytest.mark.asyncio
async def test_pipeline_discovery_failure_keeps_services_unscoped(monkeypatch):
    from types import SimpleNamespace

    from mlr_backend import pipeline
    from mlr_backend.agents.services import Services

    async def exploding_discover(rag, names, *, probe_top_k=10):
        raise RuntimeError("rag exploded")

    monkeypatch.setattr(pipeline, "discover_documents", exploding_discover)
    settings = SimpleNamespace(rag_product_scope=True, rag_probe_top_k=10)
    services = Services(llm=object(), rag=RecordingInnerRag(), settings=settings)

    same = await pipeline._scope_services_to_product("r1", services, ["TRASTUBIO"])
    assert same is services


@pytest.mark.asyncio
async def test_probe_returns_stored_doc_names():
    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        assert body["filters"] == {"collection_name": "MlrCsr"}
        return httpx.Response(
            200,
            json={"results": [
                {"text": "TRASTUBIO ...", "doc_name": "stored-uuid.pdf",
                 "page": 2, "score": 0.8}
            ]},
        )

    client = _rag_client(handler)
    pairs = await client.probe("TRASTUBIO trastuzumab", SourceDoc.CSR)
    assert pairs == [("stored-uuid.pdf", "TRASTUBIO ...")]
