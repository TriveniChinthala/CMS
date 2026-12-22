"""`claim_finder` tool combining CMS claims-harvest.ts rules with agent-studio ClaimExtract."""

from __future__ import annotations

import asyncio
import json
import re
import unicodedata
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from agent_studio.contracts.claim import CmsClaimCategory, CmsClaimType
from agent_studio.core.exceptions import RetryableError, ToolOutputError
from agent_studio.ports.llm import LLMPort as LLMAdapter
from agent_studio.ports.llm import LLMRequest, LLMResponse
from agent_studio.tools.catalog import CatalogTool
from agent_studio.tools.catalog.chunker.models import ChunkerConfig, ChunkerInput, TextChunk
from agent_studio.tools.catalog.chunker.tool import chunk_content
from agent_studio.tools.catalog.claim_finder.models import (
    ClaimCandidate,
    ClaimFinderConfig,
    ClaimFinderInput,
    ClaimFinderOutput,
    ClaimProvenanceOccurrence,
    RejectedClaimDiagnostic,
)
from agent_studio.tools.catalog.claim_finder.prompt import (
    CLAIM_FINDER_SYSTEM_PROMPT,
    CLAIM_RESPONSE_JSON_SCHEMA,
)
from agent_studio.tools.catalog.llm_task.tool import try_parse_json
from agent_studio.tools.context import ToolContext

_VALID_CLAIM_TYPES = {t.value: t for t in CmsClaimType}
_VALID_CLAIM_CATEGORIES = {c.value: c for c in CmsClaimCategory}
_VALID_SOURCE_KINDS = {"verbatim", "contextual_prose", "table_reconstruction"}
_VALID_DISPOSITIONS = {
    "propose",
    "excluded",
    "eligibility_review",
    "classification_review",
    "evidence_review",
}


def coerce_claim_type(value: Any) -> CmsClaimType | None:
    """Ported from CMS `coerceClaimType` in claims-harvest.ts."""
    if not isinstance(value, str):
        return None
    normalized = re.sub(r"[\s-]+", "_", value.strip().lower())
    return _VALID_CLAIM_TYPES.get(normalized)


def coerce_claim_category(value: Any) -> CmsClaimCategory | None:
    """Ported from CMS `coerceClaimCategory` in claims-harvest.ts."""
    if not isinstance(value, str):
        return None
    normalized = re.sub(r"[\s-]+", "_", value.strip().lower())
    return _VALID_CLAIM_CATEGORIES.get(normalized)


def coerce_confidence(value: Any) -> float | None:
    """Ported from CMS `coerceConfidence` in claims-harvest.ts."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    f = float(value)
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return max(0.0, min(1.0, f))


def _normalize_dedup_key(text: str) -> str:
    cleaned = unicodedata.normalize("NFKC", text).replace("Â®", "").replace("â„¢", "")
    return " ".join(cleaned.lower().split()).rstrip(".!?;:,")


def _deterministic_claim_id(document_id: str, block_id: str, quote: str) -> str:
    """Ported from agent-studio ClaimExtract (`uuid5(NAMESPACE_URL, ...)`)."""
    return str(uuid5(NAMESPACE_URL, json.dumps([document_id, block_id, quote])))


def _prepare_chunks(
    data: ClaimFinderInput, config: ClaimFinderConfig
) -> tuple[str, list[TextChunk], list[str]]:
    warnings: list[str] = []
    if data.chunks is not None:
        doc_id = data.document_id or "unknown-document"
        return doc_id, data.chunks, warnings

    chunk_out = chunk_content(
        ChunkerConfig(
            max_tokens=config.max_chunk_tokens,
            overlap_tokens=min(100, config.max_chunk_tokens // 4),
        ),
        ChunkerInput(document_id=data.document_id, document=data.document, sections=data.sections),
    )
    warnings.extend(chunk_out.warnings)
    return chunk_out.document_id or "unknown-document", chunk_out.chunks, warnings


async def _call_llm_with_retries(
    llm: LLMAdapter,
    request: LLMRequest,
    config: ClaimFinderConfig,
) -> LLMResponse:
    attempts = 0
    while True:
        attempts += 1
        try:
            return await llm.generate(request)
        except RetryableError:
            if attempts > config.max_retries:
                raise
            if config.retry_backoff_seconds > 0:
                await asyncio.sleep(config.retry_backoff_seconds * (2 ** (attempts - 1)))


def _parse_model_payload(response: LLMResponse, chunk_index: int) -> list[dict[str, Any]]:
    if response.stop_reason in {"max_tokens", "refusal"}:
        raise ToolOutputError("Claim finder provider response was incomplete or refused")
    payload = response.parsed if response.parsed is not None else try_parse_json(response.text)
    if isinstance(payload, list):
        raw_items = payload
    elif isinstance(payload, dict) and isinstance(payload.get("claims"), list):
        raw_items = payload["claims"]
    else:
        raise ToolOutputError(
            f"Invalid claim_finder model response for chunk {chunk_index}: "
            "expected object with `claims` list"
        )

    for idx, item in enumerate(raw_items, start=1):
        if not isinstance(item, dict):
            raise ToolOutputError(
                f"Invalid claim_finder candidate #{idx} in chunk {chunk_index}: "
                "expected JSON object"
            )
    return raw_items


async def find_claims(
    config: ClaimFinderConfig,
    data: ClaimFinderInput,
    llm: LLMAdapter,
    *,
    max_concurrency: int = 1,
) -> ClaimFinderOutput:
    """Core reusable claim identification logic.

    Historical versions (`1.0.0`, `1.1.0`) run sequentially (`max_concurrency=1`).
    `claim_finder@1.2.0` uses bounded chunk concurrency (`max_concurrency=4`) and
    merges candidates strictly in deterministic `chunk_index` order.
    """
    document_id, chunks, warnings = await asyncio.to_thread(_prepare_chunks, data, config)
    if not chunks:
        if "empty_input" not in warnings:
            warnings.append("no_claim_source_text")
        return ClaimFinderOutput(
            document_id=document_id,
            claims=[],
            rejected_candidates=[],
            chunks_processed=0,
            warnings=warnings,
        )

    async def _run_chunk(chunk: TextChunk) -> tuple[TextChunk, list[dict[str, Any]], int, int]:
        segment_payload = [
            {
                "source_block_id": seg.block_id,
                "page_number": seg.page_number,
                "block_type": seg.block_type.value if hasattr(seg.block_type, "value") else str(seg.block_type),
                "section_id": seg.section_id,
                "section_title": seg.section_title,
                "text": seg.text,
            }
            for seg in chunk.segments
        ]
        if not segment_payload:
            segment_payload = [
                {
                    "source_block_id": chunk.source_block_ids[0]
                    if chunk.source_block_ids
                    else f"chunk_{chunk.chunk_index}",
                    "page_number": chunk.pages[0] if chunk.pages else 1,
                    "section_id": chunk.section_ids[0] if chunk.section_ids else None,
                    "section_title": chunk.section_titles[0] if chunk.section_titles else None,
                    "text": chunk.text,
                }
            ]
        response = await _call_llm_with_retries(
            llm,
            LLMRequest(
                model_alias=config.model_alias,
                instructions=CLAIM_FINDER_SYSTEM_PROMPT,
                untrusted_data=json.dumps(
                    {"chunk_index": chunk.chunk_index, "excerpts": segment_payload},
                    ensure_ascii=False,
                ),
                output_schema=CLAIM_RESPONSE_JSON_SCHEMA,
                max_tokens=config.max_tokens,
                temperature=config.temperature,
            ),
            config,
        )
        raw_candidates = _parse_model_payload(response, chunk.chunk_index)
        return chunk, raw_candidates, response.input_tokens, response.output_tokens

    concurrency = max(1, int(max_concurrency))
    if concurrency == 1 or len(chunks) <= 1:
        chunk_results: list[tuple[TextChunk, list[dict[str, Any]], int, int]] = []
        for chunk in chunks:
            chunk_results.append(await _run_chunk(chunk))
    else:
        sem = asyncio.Semaphore(concurrency)

        async def _bounded_chunk(chunk: TextChunk) -> tuple[TextChunk, list[dict[str, Any]], int, int]:
            async with sem:
                return await _run_chunk(chunk)

        tasks = [asyncio.create_task(_bounded_chunk(chunk)) for chunk in chunks]
        try:
            gathered = await asyncio.gather(*tasks)
        except BaseException:
            # Cancel remaining sibling tasks cleanly on failure or cancellation.
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            raise
        # Always merge strictly in deterministic chunk order regardless of completion order.
        chunk_results = sorted(gathered, key=lambda res: res[0].chunk_index)

    merged_by_key: dict[tuple[str, str], ClaimCandidate] = {}
    used_claim_ids: set[str] = set()
    rejected: list[RejectedClaimDiagnostic] = []
    total_in = 0
    total_out = 0

    for chunk, raw_candidates, in_tok, out_tok in chunk_results:
        seg_by_block = {seg.block_id: seg for seg in chunk.segments}
        total_in += in_tok
        total_out += out_tok
        for cand_idx, raw in enumerate(raw_candidates, start=1):
            raw_text = raw.get("claim_text")
            claim_text = raw_text.strip() if isinstance(raw_text, str) else ""
            raw_type = raw.get("claim_type")
            claim_type = coerce_claim_type(raw_type)
            raw_block_id = raw.get("source_block_id")
            block_id = raw_block_id.strip() if isinstance(raw_block_id, str) else ""
            raw_quote = raw.get("source_quote")
            source_quote = raw_quote.strip() if isinstance(raw_quote, str) else ""

            if not claim_text:
                rejected.append(
                    RejectedClaimDiagnostic(
                        chunk_index=chunk.chunk_index,
                        candidate_index=cand_idx,
                        raw_claim_type=str(raw_type) if raw_type is not None else None,
                        reason_code="missing_claim_text",
                        reason="Candidate is missing non-empty claim_text.",
                    )
                )
                continue

            if claim_type is None:
                rejected.append(
                    RejectedClaimDiagnostic(
                        chunk_index=chunk.chunk_index,
                        candidate_index=cand_idx,
                        raw_claim_text=claim_text[:200],
                        raw_claim_type=str(raw_type) if raw_type is not None else None,
                        reason_code="unknown_claim_type",
                        reason="Candidate claim_type is not an allowed CMS Claims Library type.",
                    )
                )
                continue

            if not block_id or not source_quote:
                rejected.append(
                    RejectedClaimDiagnostic(
                        chunk_index=chunk.chunk_index,
                        candidate_index=cand_idx,
                        raw_claim_text=claim_text[:200],
                        raw_claim_type=claim_type.value,
                        reason_code="missing_source_reference",
                        reason="Candidate is missing source_block_id or source_quote.",
                    )
                )
                continue

            seg = seg_by_block.get(block_id)
            if seg is None:
                rejected.append(
                    RejectedClaimDiagnostic(
                        chunk_index=chunk.chunk_index,
                        candidate_index=cand_idx,
                        raw_claim_text=claim_text[:200],
                        raw_claim_type=claim_type.value,
                        reason_code="unknown_source_block",
                        reason=(
                            f"Cited source_block_id '{block_id}' "
                            f"was not present in chunk {chunk.chunk_index}."
                        ),
                    )
                )
                continue

            page_number = seg.page_number
            source_kind = (
                raw.get("source_kind")
                if raw.get("source_kind") in _VALID_SOURCE_KINDS
                else "verbatim"
            )
            if source_kind == "verbatim":
                quote_words = source_quote.split()
                quote_pat = r"\s+".join(re.escape(w) for w in quote_words)
                if not quote_words or re.search(quote_pat, seg.text) is None:
                    rejected.append(
                        RejectedClaimDiagnostic(
                            chunk_index=chunk.chunk_index,
                            candidate_index=cand_idx,
                            raw_claim_text=claim_text[:200],
                            raw_claim_type=claim_type.value,
                            reason_code="quote_not_in_source_block",
                            reason=f"Verbatim source_quote was not found in block '{block_id}'.",
                        )
                    )
                    continue
            disposition = (
                raw.get("disposition")
                if raw.get("disposition") in _VALID_DISPOSITIONS
                else "propose"
            )
            source_context = (
                raw.get("source_context").strip()
                if isinstance(raw.get("source_context"), str) and raw.get("source_context").strip()
                else None
            )
            eligibility_reason = (
                raw.get("eligibility_reason").strip()
                if isinstance(raw.get("eligibility_reason"), str)
                and raw.get("eligibility_reason").strip()
                else None
            )

            # Non-factual slogans/taglines marked `excluded` belong in `rejected_candidates`,
            # not in proposed claims where downstream tools would create blocked drafts.
            if disposition == "excluded":
                rejected.append(
                    RejectedClaimDiagnostic(
                        chunk_index=chunk.chunk_index,
                        candidate_index=cand_idx,
                        raw_claim_text=claim_text[:200],
                        raw_claim_type=claim_type.value,
                        reason_code="excluded_non_factual",
                        reason=eligibility_reason
                        or "Candidate marked excluded (non-factual/promotional slogan).",
                    )
                )
                continue

            occurrence = ClaimProvenanceOccurrence(
                chunk_index=chunk.chunk_index,
                page_number=page_number,
                source_block_ids=[block_id],
                section_id=seg.section_id,
                section_title=seg.section_title,
                source_quote=source_quote,
                source_context=source_context,
            )

            dedup_key = (claim_type.value, _normalize_dedup_key(claim_text))
            existing = merged_by_key.get(dedup_key)
            if existing is not None:
                if block_id not in existing.source_block_ids:
                    existing.source_block_ids.append(block_id)
                # Keep all distinct provenance occurrences (e.g., overlap or repeated mention)
                if not any(
                    occ.source_block_ids == occurrence.source_block_ids
                    and occ.page_number == occurrence.page_number
                    and occ.source_quote == occurrence.source_quote
                    for occ in existing.provenance_occurrences
                ):
                    existing.provenance_occurrences.append(occurrence)
                continue

            claim_id = _deterministic_claim_id(document_id, block_id, source_quote)
            if claim_id in used_claim_ids:
                # A single source block+quote can legitimately support multiple distinct claims.
                claim_id = str(
                    uuid5(
                        NAMESPACE_URL,
                        json.dumps([document_id, block_id, source_quote, claim_type.value, claim_text]),
                    )
                )
            used_claim_ids.add(claim_id)
            merged_by_key[dedup_key] = ClaimCandidate(
                claim_id=claim_id,
                claim_text=claim_text,
                claim_type=claim_type,
                claim_category=coerce_claim_category(raw.get("claim_category")),
                source_kind=source_kind,
                source_quote=source_quote,
                source_context=source_context,
                page_number=page_number,
                source_block_ids=[block_id],
                section_id=seg.section_id,
                section_title=seg.section_title,
                confidence=coerce_confidence(raw.get("confidence")),
                disposition=disposition,
                eligibility_reason=eligibility_reason,
                requires_source_verification=True,
                provenance_occurrences=[occurrence],
            )

    if rejected:
        warnings.append(f"rejected_candidates:{len(rejected)}")

    return ClaimFinderOutput(
        document_id=document_id,
        claims=list(merged_by_key.values()),
        rejected_candidates=rejected,
        chunks_processed=len(chunks),
        warnings=warnings,
        input_tokens=total_in,
        output_tokens=total_out,
    )


class ClaimFinderTool(CatalogTool):
    """Identify candidate promotional/medical claims with preserved source provenance."""

    name = "claim_finder"
    version = "1.0.0"
    description = (
        "Extract candidate claims from chunks or normalized documents using an LLM adapter"
    )
    input_model = ClaimFinderInput
    output_model = ClaimFinderOutput
    config_model = ClaimFinderConfig
    uses_llm = True

    async def run(
        self, config: ClaimFinderConfig, data: ClaimFinderInput, ctx: ToolContext
    ) -> ClaimFinderOutput:
        llm = ctx.require_llm()
        return await find_claims(config, data, llm)


class ClaimFinderV1_1Tool(ClaimFinderTool):
    """Claim finder v1.1.0 routing excluded slogans to rejected_candidates with CMS taxonomy."""

    version = "1.1.0"


class ClaimFinderV1_2Tool(ClaimFinderV1_1Tool):
    """Claim finder v1.2.0 with bounded chunk concurrency (max 4) and deterministic merge order."""

    version = "1.2.0"

    async def run(
        self, config: ClaimFinderConfig, data: ClaimFinderInput, ctx: ToolContext
    ) -> ClaimFinderOutput:
        llm = ctx.require_llm()
        return await find_claims(config, data, llm, max_concurrency=4)
