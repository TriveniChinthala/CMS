"""Tests for the classifier dispatcher and the classifier-service client.

Offline: the service is simulated with ``httpx.MockTransport``; the LLM path
uses ``FakeLLMClient``.
"""

from __future__ import annotations

import json

import httpx
import pytest

from mlr_backend.classification.dispatcher import classify_document
from mlr_backend.classification.groups import Group
from mlr_backend.classification.service_client import (
    ClassifierServiceError,
    classify_via_service,
)
from mlr_backend.core.config import Settings
from mlr_backend.core.enums import MaterialType
from mlr_backend.ingestion.pdf_extractor import ContentBlock
from tests.conftest import FakeLLMClient

_BLOCKS = [ContentBlock(id="b0", text="GLUCERAN reduced HbA1c by 1.8%", page=1)]

_SERVICE_BODY = {
    "material_type": "detail_aid",
    "groups": {"efficacy_claim": ["GLUCERAN reduced HbA1c by 1.8%"]},
    "engine": "llm",
}

# The dispatcher sanitizes results against the document blocks, so canned
# responses must quote text that actually exists in _BLOCKS. The LLM and the
# fake service are told apart by the GROUP they use, not the text.
_LLM_BODY = json.dumps(
    {
        "material_type": "webpage",
        "groups": {"headline_key_message": ["GLUCERAN reduced HbA1c by 1.8%"]},
    }
)


def _settings(backend: str, engine: str = "llm") -> Settings:
    return Settings(
        classifier_backend=backend,
        classifier_base_url="http://classifier.test",
        classifier_engine=engine,
        openai_api_key="test",
    )


def _service_client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


@pytest.mark.asyncio
async def test_service_client_parses_response():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/classify"
        sent = json.loads(request.content)
        assert sent["blocks"][0]["id"] == "b0"
        # The EC2-configured engine choice rides along in the request.
        assert sent["engine"] == "setfit"
        return httpx.Response(200, json=_SERVICE_BODY)

    result = await classify_via_service(
        _BLOCKS,
        _settings("service", engine="setfit"),
        client=_service_client(handler),
    )
    assert result.material_type is MaterialType.DETAIL_AID
    assert result.groups[Group.EFFICACY_CLAIM] == [
        "GLUCERAN reduced HbA1c by 1.8%"
    ]


@pytest.mark.asyncio
async def test_service_client_raises_on_http_error():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(502, text="bad gateway")

    with pytest.raises(ClassifierServiceError):
        await classify_via_service(
            _BLOCKS, _settings("service"), client=_service_client(handler)
        )


@pytest.mark.asyncio
async def test_dispatcher_default_llm_backend_skips_service(monkeypatch):
    async def boom(*args, **kwargs):
        raise AssertionError("service must not be called when backend=llm")

    monkeypatch.setattr(
        "mlr_backend.classification.dispatcher.classify_via_service", boom
    )
    llm = FakeLLMClient(_LLM_BODY)
    result = await classify_document(_BLOCKS, llm, _settings("llm"))
    assert result.material_type is MaterialType.WEBPAGE
    assert result.groups[Group.HEADLINE_KEY_MESSAGE] == [
        "GLUCERAN reduced HbA1c by 1.8%"
    ]


@pytest.mark.asyncio
async def test_dispatcher_service_backend_uses_service(monkeypatch):
    from mlr_backend.classification.classifier import ClassificationResult

    async def fake_service(blocks, settings, **kwargs):
        return ClassificationResult(
            material_type=MaterialType.DETAIL_AID,
            groups={Group.EFFICACY_CLAIM: ["GLUCERAN reduced HbA1c by 1.8%"]},
        )

    monkeypatch.setattr(
        "mlr_backend.classification.dispatcher.classify_via_service", fake_service
    )
    llm = FakeLLMClient(_LLM_BODY)
    result = await classify_document(_BLOCKS, llm, _settings("service"))
    assert result.groups[Group.EFFICACY_CLAIM] == ["GLUCERAN reduced HbA1c by 1.8%"]
    assert Group.HEADLINE_KEY_MESSAGE not in result.groups  # LLM path not used


@pytest.mark.asyncio
async def test_dispatcher_populates_trademark_from_brand_occurrences(monkeypatch):
    """Brand mentions are routed to TRADEMARK_BRAND even when the LLM omitted it."""
    async def boom(*args, **kwargs):
        raise AssertionError("service must not be called when backend=llm")

    monkeypatch.setattr(
        "mlr_backend.classification.dispatcher.classify_via_service", boom
    )
    body = json.dumps(
        {
            "material_type": "detail_aid",
            "product": {"brand_names": ["GLUCERAN"], "molecule_names": []},
            # Classifier put the brand sentence in efficacy_claim, NOT trademark_brand.
            "groups": {"efficacy_claim": ["GLUCERAN reduced HbA1c by 1.8%"]},
        }
    )
    result = await classify_document(_BLOCKS, FakeLLMClient(body), _settings("llm"))
    # The deterministic backbone added the brand occurrence (one-word window) to
    # the trademark group.
    assert result.groups[Group.TRADEMARK_BRAND] == ["GLUCERAN reduced"]


@pytest.mark.asyncio
async def test_dispatcher_falls_back_to_llm_when_service_fails(monkeypatch):
    async def failing_service(blocks, settings, **kwargs):
        raise ClassifierServiceError("down")

    monkeypatch.setattr(
        "mlr_backend.classification.dispatcher.classify_via_service", failing_service
    )
    llm = FakeLLMClient(_LLM_BODY)
    result = await classify_document(_BLOCKS, llm, _settings("service"))
    assert result.material_type is MaterialType.WEBPAGE
    assert result.groups[Group.HEADLINE_KEY_MESSAGE] == [
        "GLUCERAN reduced HbA1c by 1.8%"
    ]
