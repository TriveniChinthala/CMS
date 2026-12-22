"""LLM-based content classification (document-level: group -> verbatim texts).

A single (or chunked) LLM call reads the whole promotional document and returns:
  * the overall ``material_type``
  * a mapping of each applicable content group to the VERBATIM texts in the
    document that belong to that group.

This is DOMAIN-DEEP routing + verbatim extraction, not a plain-English pass and
not paraphrasing. Downstream check agents read only the groups they validate.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from mlr_backend.classification.groups import GROUP_DESCRIPTIONS, Group
from mlr_backend.classification.product import ProductNames, product_from_payload
from mlr_backend.core.enums import MaterialType
from mlr_backend.core.prompts import load_prompt
from mlr_backend.ingestion.pdf_extractor import ContentBlock

if TYPE_CHECKING:
    from mlr_backend.llm.client import LLMClient

log = logging.getLogger(__name__)

_MAX_CHARS_PER_CLASSIFICATION_CALL = 14000

MATERIAL_TYPE_DESCRIPTIONS: dict[MaterialType, str] = {
    MaterialType.DETAIL_AID: "Sales detail aid / visual aid used by reps during HCP visits; dense efficacy, safety, dosing.",
    MaterialType.APPROVED_EMAIL: "Brief approved email to HCPs sharing clinical news or an invitation, usually with links.",
    MaterialType.WEBPAGE: "Branded website / web page content (indication, MOA, efficacy, safety, resources).",
    MaterialType.PATIENT_LEAFLET: "Plain-language patient education leaflet about the drug and what to expect.",
    MaterialType.CONFERENCE_POSTER: "Scientific conference poster or abstract summarizing a clinical trial.",
}



@dataclass
class ClassificationResult:
    """Document-level classification: material type + product + group -> texts."""

    material_type: MaterialType | None
    groups: dict[Group, list[str]] = field(default_factory=dict)
    product: ProductNames = field(default_factory=ProductNames)
    text_locations: dict[str, list] = field(default_factory=dict)  # text -> list[TextLocation]


async def classify_blocks(
    blocks: list[ContentBlock], llm: LLMClient, *, seed: int | None = None
) -> ClassificationResult:
    """Classify the whole document into a material type + group -> texts map.

    The document is sent as one body of content (chunked only if very large);
    group texts from each chunk are merged, preserving order and de-duplicating.
    ``seed`` is forwarded to the LLM call for best-effort reproducibility.

    Blocks are sorted by (page, bbox, text) **before** chunking so the
    classification input is deterministic regardless of extraction order.
    Also builds a text -> locations mapping for cross-page deduplication tracking.
    """
    if not blocks:
        return ClassificationResult(material_type=None, groups={}, text_locations={})

    # --- Deterministic input ordering ---
    blocks = sorted(blocks, key=lambda b: (b.page or 0, str(b.bbox), b.text))

    chunks = _content_chunks(blocks)
    log.info("Classifying document (%d block(s), %d LLM call(s))", len(blocks), len(chunks))

    material_type: MaterialType | None = None
    product = ProductNames()
    merged: dict[Group, list[str]] = {}
    
    # Build text -> block mapping for location tracking
    text_to_blocks: dict[str, list[ContentBlock]] = {}
    for block in blocks:
        text = " ".join(block.text.split())
        if text:
            text_to_blocks.setdefault(text, []).append(block)
    
    for index, content in enumerate(chunks, start=1):
        system, user = _build_classification_prompt(content)
        raw = await llm.complete(
            system, user,
            json_mode=True,
            temperature=0.0,
            seed=seed,
        )
        chunk_material_type, chunk_product, chunk_groups = (
            _parse_classification_response(raw)
        )
        if material_type is None:
            material_type = chunk_material_type
        product = product.merged_with(chunk_product)
        for group, texts in chunk_groups.items():
            bucket = merged.setdefault(group, [])
            for text in texts:
                if text not in bucket:
                    bucket.append(text)
        log.debug("Classification chunk %d/%d -> %d group(s)",
                  index, len(chunks), len(chunk_groups))

    log.info(
        "Classification complete: material_type=%s, groups=%d, "
        "product brands=%s molecules=%s",
        material_type, len(merged), product.brands, product.molecules,
    )
    
    # Build text_locations map
    from mlr_backend.agents.context import TextLocation
    text_locations: dict[str, list[TextLocation]] = {}
    for text, block_list in text_to_blocks.items():
        text_locations[text] = [
            TextLocation(page=block.page, bbox=block.bbox)
            for block in block_list
        ]
    
    return ClassificationResult(
        material_type=material_type, groups=merged, product=product,
        text_locations=text_locations,
    )


def _clean_block_text(text: str) -> str:
    """Normalize excessive whitespace while preserving single line breaks."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    return "\n".join(lines)


def _content_chunks(blocks: list[ContentBlock]) -> list[str]:
    """Join block text into one document, pre-cleaning boilerplate and chunking under budget."""
    chunks: list[str] = []
    current: list[str] = []
    current_chars = 0
    seen_headers: dict[str, int] = {}

    for block in blocks:
        text = _clean_block_text(block.text)
        if not text:
            continue
        # Skip identical repeated long boilerplate header/footer blocks across distinct pages
        key = text.lower()
        if len(key) > 80:
            last_page = seen_headers.get(key)
            if last_page is not None and block.page is not None and last_page != block.page:
                continue
            if block.page is not None:
                seen_headers[key] = block.page

        if current and current_chars + len(text) > _MAX_CHARS_PER_CLASSIFICATION_CALL:
            chunks.append("\n".join(current))
            current = []
            current_chars = 0
        current.append(text)
        current_chars += len(text) + 1
    if current:
        chunks.append("\n".join(current))
    return chunks or [""]


def _build_classification_prompt(content: str) -> tuple[str, str]:
    """Build the ``(system, user)`` messages for one classification call."""
    material_type_lines = "\n".join(
        f"- {mt.value}: {MATERIAL_TYPE_DESCRIPTIONS[mt]}" for mt in MaterialType
    )
    group_lines = "\n".join(
        f"- {group.value}: {desc}" for group, desc in GROUP_DESCRIPTIONS.items()
    )
    user = load_prompt("classification_user").format(
        material_type_lines=material_type_lines,
        group_lines=group_lines,
        content=content,
    )
    return load_prompt("classification_system"), user


def _parse_classification_response(
    raw: str,
) -> tuple[MaterialType | None, ProductNames, dict[Group, list[str]]]:
    """Parse the LLM JSON into (material_type, product, {group: [texts]}).

    Tolerant: unknown group keys are dropped, non-string texts skipped, an
    unrecognised material type yields ``None``, and a missing/malformed
    ``product`` yields empty name lists.
    """
    try:
        parsed = json.loads(_json_payload(raw))
    except json.JSONDecodeError:
        return None, ProductNames(), {}
    if not isinstance(parsed, dict):
        return None, ProductNames(), {}

    material_type = _parse_material_type(parsed.get("material_type"))
    product = product_from_payload(parsed.get("product"))

    groups: dict[Group, list[str]] = {}
    _merge_items(parsed.get("items"), groups)
    _merge_groups_map(parsed.get("groups"), groups)
    return material_type, product, groups


def _add_group_text(groups: dict[Group, list[str]], group: Group, text: str) -> None:
    """Append ``text`` to ``group``'s bucket unless already present."""
    bucket = groups.setdefault(group, [])
    if text not in bucket:
        bucket.append(text)


def _merge_items(raw_items: Any, groups: dict[Group, list[str]]) -> None:
    """Merge the sentence-centric schema ``items: [{text, groups:[...]}]``."""
    if not isinstance(raw_items, list):
        return
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        text = item.get("text")
        item_groups = item.get("groups")
        if not isinstance(text, str) or not isinstance(item_groups, list):
            continue
        cleaned = " ".join(text.split())
        if not cleaned:
            continue
        for key in item_groups:
            group = _parse_group_value(key)
            if group is not None:
                _add_group_text(groups, group, cleaned)


def _merge_groups_map(raw_groups: Any, groups: dict[Group, list[str]]) -> None:
    """Merge the legacy group-centric map ``groups: {group: [texts]}``."""
    if not isinstance(raw_groups, dict):
        return
    for key, value in raw_groups.items():
        group = _parse_group_value(key)
        if group is None or not isinstance(value, list):
            continue
        for text in _clean_texts(value):
            _add_group_text(groups, group, text)


def _clean_texts(values: list[Any]) -> list[str]:
    """Return de-duplicated, whitespace-normalised verbatim strings."""
    texts: list[str] = []
    seen: set[str] = set()
    for value in values:
        if not isinstance(value, str):
            continue
        cleaned = " ".join(value.split())
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            texts.append(cleaned)
    return texts


def _parse_material_type(value: Any) -> MaterialType | None:
    """Map a model-provided string to a :class:`MaterialType`, or ``None``."""
    if not isinstance(value, str):
        return None
    label = value.strip().lower().replace(" ", "_").replace("-", "_")
    by_value = {mt.value: mt for mt in MaterialType}
    by_name = {mt.name.lower(): mt for mt in MaterialType}
    return by_value.get(label) or by_name.get(label)


def _parse_group_value(value: Any) -> Group | None:
    """Map a model-provided group key to a :class:`Group`, or ``None``."""
    if not isinstance(value, str):
        return None
    label = value.strip()
    by_value = {group.value: group for group in Group}
    by_name = {group.name: group for group in Group}
    return by_value.get(label) or by_name.get(label.upper())


def _json_payload(raw: str) -> str:
    """Return the JSON object portion from a model response (strip fences)."""
    cleaned = raw.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.strip("`").strip()
        if cleaned.lower().startswith("json"):
            cleaned = cleaned[4:].strip()
    if cleaned.startswith("{"):
        return cleaned
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start >= 0 and end > start:
        return cleaned[start : end + 1]
    return cleaned