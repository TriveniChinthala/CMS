"""HTTP client for the standalone content-classifier service.

Thin async wrapper around the service's ``POST /v1/classify`` endpoint. The
service returns the same contract the in-process LLM classifier produces
(material type + group value -> verbatim texts), so the response is mapped
straight back onto :class:`ClassificationResult`.
"""

from __future__ import annotations

import logging
from typing import Any

import httpx

from mlr_backend.core.retry import async_retry

from mlr_backend.classification.classifier import (
    ClassificationResult,
    _clean_texts,
    _parse_group_value,
    _parse_material_type,
)
from mlr_backend.classification.groups import Group
from mlr_backend.classification.product import product_from_payload
from mlr_backend.core.config import Settings
from mlr_backend.ingestion.pdf_extractor import ContentBlock

log = logging.getLogger(__name__)


class ClassifierServiceError(RuntimeError):
    """The classifier service was unreachable or returned an invalid response."""


async def classifier_service_health(
    settings: Settings, *, client: httpx.AsyncClient | None = None
) -> bool:
    """True if the remote classifier service answers its health endpoint."""
    url = f"{settings.classifier_base_url.rstrip('/')}/health"
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=5.0)
    try:
        response = await http.get(url)
        return response.status_code == 200
    except httpx.HTTPError:
        return False
    finally:
        if owns_client:
            await http.aclose()


async def classify_via_service(
    blocks: list[ContentBlock],
    settings: Settings,
    *,
    client: httpx.AsyncClient | None = None,
) -> ClassificationResult:
    """POST the blocks to the classifier service and parse its response.

    Raises :class:`ClassifierServiceError` on any transport/HTTP/shape problem
    so the caller can fall back to the in-process LLM classifier.
    """
    payload = {
        "blocks": [
            {"id": block.id, "text": block.text, "page": block.page}
            for block in blocks
        ],
        "engine": settings.classifier_engine,
    }
    url = f"{settings.classifier_base_url.rstrip('/')}/v1/classify"

    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=settings.classifier_timeout_seconds)
    try:
        async def _do() -> dict:
            response = await http.post(url, json=payload)
            response.raise_for_status()
            return response.json()

        body = await async_retry(
            _do,
            retries=settings.request_max_retries,
            wait_seconds=settings.request_retry_wait_seconds,
            backoff=settings.request_retry_backoff,
            max_wait=settings.request_retry_max_wait,
            what="classifier service",
        )
    except (httpx.HTTPError, ValueError) as exc:
        raise ClassifierServiceError("classifier service request failed") from exc
    finally:
        if owns_client:
            await http.aclose()

    if not isinstance(body, dict):
        raise ClassifierServiceError("classifier service returned a non-object body")
    return _parse_service_response(body)


def _parse_service_response(body: dict[str, Any]) -> ClassificationResult:
    """Map the service JSON onto a :class:`ClassificationResult` (tolerant).
    
    Note: text_locations are not provided by the service, will be empty dict.
    The dispatcher/pipeline will need to build them from blocks if needed.
    """
    material_type = _parse_material_type(body.get("material_type"))
    product = product_from_payload(body.get("product"))
    groups: dict[Group, list[str]] = {}
    raw_groups = body.get("groups")
    if isinstance(raw_groups, dict):
        for key, value in raw_groups.items():
            group = _parse_group_value(key)
            if group is None or not isinstance(value, list):
                continue
            texts = _clean_texts(value)
            if texts:
                groups[group] = texts
    return ClassificationResult(
        material_type=material_type, groups=groups, product=product,
        text_locations={},  # Service doesn't provide locations; built separately
    )
