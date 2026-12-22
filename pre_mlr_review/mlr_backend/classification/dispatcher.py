"""Select the classification engine based on configuration.

``CLASSIFIER_BACKEND=llm`` (default) keeps today's in-process LLM classifier.
``CLASSIFIER_BACKEND=service`` calls the standalone content-classifier API
first and falls back to the in-process LLM classifier if the service is
unreachable or returns an unusable response — classification never hard-fails
just because the remote service is down.

Classification consistency fixes applied here:
* Cache lookup/store: same document + configuration always reuses a stored result.
* Deterministic output normalisation: each group's text list is sorted before
  returning so the order is stable across runs.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any
from typing import TYPE_CHECKING, Any

from mlr_backend.classification.classifier import ClassificationResult, classify_blocks
from mlr_backend.classification.groups import Group
from mlr_backend.classification.sanitize import sanitize_classification
from mlr_backend.classification.service_client import (
    ClassifierServiceError,
    classify_via_service,
)
from mlr_backend.classification.trademark_occurrences import brand_occurrences
from mlr_backend.core.config import Settings
from mlr_backend.ingestion.pdf_extractor import ContentBlock
from mlr_backend.llm.client import LLMClient

if TYPE_CHECKING:
    from mlr_backend.classification.cache import ClassificationCache

log = logging.getLogger(__name__)


async def classify_document(
    blocks: list[ContentBlock],
    llm: LLMClient,
    settings: Settings,
    *,
    cache: "ClassificationCache | None" = None,
) -> ClassificationResult:
    """Classify ``blocks`` with the configured engine (service or LLM).

    ``cache`` is an optional :class:`~mlr_backend.classification.cache.ClassificationCache`
    instance.  When provided:

    * A cache hit returns the stored result without calling the LLM.
    * A cache miss stores the freshly computed result before returning.

    The cache key is deterministic: SHA-256(sorted block texts + prompt version
    + LLM model + classification seed), so the same document and configuration
    always resolve to the same cache entry.
    """
    # Deferred imports to avoid circular dependencies.
    from mlr_backend.classification.cache import compute_cache_key  # noqa: PLC0415
    from mlr_backend.core.prompts import prompt_version as _prompt_version  # noqa: PLC0415

    backend = (settings.classifier_backend or "llm").strip().lower()
    configured = (
        f"service:{settings.classifier_engine}" if backend == "service" else "llm"
    )
    log.info("Classifier backend configured: %s", configured)

    # ------------------------------------------------------------------
    # Cache lookup
    # ------------------------------------------------------------------
    cache_key: str | None = None
    if cache is not None:
        cache_key = compute_cache_key(
            blocks,
            prompt_version=_prompt_version(),
            llm_model=settings.llm_model,
            classification_seed=settings.classification_seed,
        )
        cached = cache.get(cache_key)
        if cached is not None:
            # Re-attach live text_locations (never stored in cache).
            cached = _attach_text_locations(cached, blocks)
            # Still apply the deterministic brand-merge on the cached result
            # so any structural change to blocks is reflected.
            sanitized = sanitize_classification(cached, blocks)
            sanitized = _merge_group(
                sanitized, Group.TRADEMARK_BRAND,
                brand_occurrences(blocks, sanitized.product),
            )
            sanitized = _normalize_groups(sanitized)
            return sanitized

    # ------------------------------------------------------------------
    # Full classification (service or in-process LLM)
    # ------------------------------------------------------------------
    result: ClassificationResult | None = None
    if backend == "service":
        try:
            result = await classify_via_service(blocks, settings)
            log.info("Classification served by the classifier service")
        except ClassifierServiceError:
            log.exception(
                "Classifier service unavailable; falling back to the LLM classifier"
            )

    if result is None:
        result = await classify_blocks(blocks, llm, seed=settings.classification_seed)

    # Build text_locations if not already present (service path doesn't provide them).
    if not result.text_locations:
        result = _attach_text_locations(result, blocks)

    # Engine-agnostic guarantee: verbatim-in-document, no junk fragments.
    sanitized = sanitize_classification(result, blocks)

    # Deterministic backbone for the trademark check: marking review needs EVERY
    # brand occurrence (marked and unmarked), which document-level classification
    # is not designed to enumerate - so guarantee it here.  Other groups
    # (disclaimer, citation, ...) are populated by the classifier prompt.
    sanitized = _merge_group(
        sanitized, Group.TRADEMARK_BRAND,
        brand_occurrences(blocks, sanitized.product),
    )

    # Normalise: sort each group's text list for deterministic output ordering.
    sanitized = _normalize_groups(sanitized)

    # ------------------------------------------------------------------
    # Cache store  (store the sanitised, normalised result)
    # ------------------------------------------------------------------
    if cache is not None and cache_key is not None:
        cache.put(cache_key, sanitized)

    return sanitized


# ---------------------------------------------------------------------------
# Private helpers
# ---------------------------------------------------------------------------

def _attach_text_locations(
    result: ClassificationResult,
    blocks: list[ContentBlock],
) -> ClassificationResult:
    """Rebuild text_locations from live blocks (never stored in the cache)."""
    from mlr_backend.agents.context import TextLocation  # noqa: PLC0415

    text_to_blocks: dict[str, list[ContentBlock]] = {}
    for block in blocks:
        text = " ".join(block.text.split())
        if text:
            text_to_blocks.setdefault(text, []).append(block)

    text_locations: dict[str, list[Any]] = {
        text: [TextLocation(page=b.page, bbox=b.bbox) for b in block_list]
        for text, block_list in text_to_blocks.items()
    }
    return ClassificationResult(
        material_type=result.material_type,
        groups=result.groups,
        product=result.product,
        text_locations=text_locations,
    )


def _normalize_groups(result: ClassificationResult) -> ClassificationResult:
    """Sort each group's text list so output order is deterministic across runs."""
    normalized = {group: sorted(texts) for group, texts in result.groups.items()}
    return ClassificationResult(
        material_type=result.material_type,
        groups=normalized,
        product=result.product,
        text_locations=result.text_locations,
    )


def _merge_group(
    result: ClassificationResult, group: Group, texts: list[str]
) -> ClassificationResult:
    """Merge deterministic ``texts`` into ``group`` (dedup, order preserved)."""
    if not texts:
        return result
    existing = result.groups.get(group, [])
    merged = list(existing)
    seen = {" ".join(text.split()).casefold() for text in existing}
    for text in texts:
        key = " ".join(text.split()).casefold()
        if key not in seen:
            seen.add(key)
            merged.append(text)
    if merged == existing:
        return result
    groups = dict(result.groups)
    groups[group] = merged
    return ClassificationResult(
        material_type=result.material_type,
        groups=groups,
        product=result.product,
        text_locations=result.text_locations,
    )
