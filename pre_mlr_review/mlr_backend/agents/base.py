"""Check-agent abstraction, shared grounded-check flow, and result models.

``CheckAgent`` is the interface every check implements. ``GroundedCheckAgent``
provides the default LLM-driven flow: gather the verbatim texts for the check's
``target_groups`` -> retrieve source evidence from RAG -> ask the LLM for a
verdict. Concrete checks are mostly declarative metadata plus optional prompt
overrides.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, ClassVar

from mlr_backend.agents.context import ReviewContext
from mlr_backend.core.prompts import load_prompt
from mlr_backend.agents.provenance import match_quote_to_chunk, parse_version_token
from mlr_backend.agents.services import Services
from mlr_backend.classification.groups import Group
from mlr_backend.core.enums import CheckStatus, MaterialType, SourceDoc
from mlr_backend.core.timing import log_timing
from mlr_backend.rag.client import EvidenceChunk

log = logging.getLogger(__name__)

# Cap on targeted quote lookups per verdict (each is one RAG call per source).
_MAX_QUOTE_LOOKUPS = 12


# ---------------------------------------------------------------------------
# Result models
# ---------------------------------------------------------------------------


@dataclass
class Evidence:
    """A source snippet from the RAG that grounded a verdict.

    ``source_doc`` is the source document in the RAG it was retrieved from (CSR /
    label / claims / literature) - not the promotional document under review.
    ``verified`` is True only when ``snippet`` literally appears in a retrieved
    chunk; provenance (doc/page/section/score) is then copied from that chunk,
    never from the model. ``version`` is parsed from the source filename.
    """

    source_doc: str
    snippet: str
    page: int | None
    score: float
    section: str = ""
    verified: bool = False
    version: str | None = None


@dataclass
class FlaggedContent:
    """A promotional text the agent flagged, with the issue found."""

    text: str
    issue: str


@dataclass
class ChecklistResult:
    """The outcome of a single regulatory checklist item within a check agent.

    This is populated by agents that cover multiple checklist IDs (e.g.
    ``regulatory.indication_exact_match`` covers IDs 397-400, 442, 449, 450).
    It is derived purely from the existing LLM verdict and requires no extra
    LLM calls.
    """

    checklist_id: int
    requirement: str
    status: str  # PASS | FAIL | NEEDS_REVIEW | NOT_APPLICABLE
    reason: str = ""
    supporting_evidence: list[str] = field(default_factory=list)
    # Populated only for FAIL or NEEDS_REVIEW items.
    recommendation: str = ""
    reviewed_content: list[str] = field(default_factory=list)


@dataclass
class ContentAssessment:
    """The model's per-text verdict: WHY each examined text passed or failed.

    ``quotes`` are the model's claimed verbatim source passages for THIS text;
    after verification, ``evidence`` holds only the quotes that literally
    matched a retrieved chunk (with provenance copied from that chunk). A
    "supported" item whose quotes all fail verification is downgraded to
    ``cannot_verify`` - support that cannot be audited does not count.
    """

    content: str
    verdict: str  # supported | not_supported | cannot_verify
    # The model's certainty in THIS verdict given the cited evidence (0-100).
    # This - not the retrieval similarity score - is what the UI shows.
    confidence: float = 0.0
    reason: str = ""
    # Actionable fix, populated ONLY for not_supported (flagged) items - how to
    # bring the text in line with the source. Empty for supported/cannot_verify.
    suggestion: str = ""
    quotes: list[str] = field(default_factory=list)
    evidence: list[Evidence] = field(default_factory=list)
    # Rule-based checks: the checklist requirement this verdict was judged against
    # (their "source", since they retrieve no documents).
    rule: str = ""
    # The checklist item this verdict belongs to, when the check covers several.
    checklist_id: int | None = None


@dataclass
class CheckResult:
    """The outcome of a single check agent."""

    check_id: str
    review_area: str
    sub_category: str
    title: str
    status: CheckStatus
    confidence: float = 0.0
    # Reasoning confidence (model) vs retrieval confidence (best verified
    # evidence score) are reported separately for auditability.
    retrieval_confidence: float = 0.0
    rationale: str = ""
    evidence: list[Evidence] = field(default_factory=list)
    flagged_content: list[FlaggedContent] = field(default_factory=list)
    # Per-text verdicts with their own reason and evidence (when the model
    # provided them; empty for legacy/overridden prompts).
    assessments: list[ContentAssessment] = field(default_factory=list)
    # What the check looked at: its target groups and the texts per group.
    target_groups: list[str] = field(default_factory=list)
    examined: dict[str, list[str]] = field(default_factory=dict)
    # The exact query string sent to RAG (empty for non-grounded checks).
    retrieval_query: str = ""
    # True when the check is asked to assess every examined text, so a text with
    # no per-item verdict is unverified (needs review). Rule checks evaluate rules,
    # not texts - a text no rule touched is not a review item.
    unassessed_texts_need_review: bool = True
    # Per-checklist-ID breakdown populated by agents that cover multiple IDs.
    # Empty for agents that do not implement checklist-level reporting.
    checklist_results: list[ChecklistResult] = field(default_factory=list)
    # Regulatory requirements applicable to this check's jurisdiction.
    # Populated by agents that cover multiple checklist IDs; each entry is
    # {"checklist_id": int, "requirement": str}.  Used by the reporting layer
    # to annotate every content item with its traceability references without
    # duplicating the item per requirement.
    applicable_regulatory_requirements: list[dict] = field(default_factory=list)
    # Performance metrics (populated by pipeline runner)
    duration_ms: float = 0.0
    check_token_usage: dict[str, int] = field(default_factory=dict)


# ---------------------------------------------------------------------------
# Shared prompt helpers
# ---------------------------------------------------------------------------


def format_texts_by_group(texts_by_group: dict[Group, list[str]]) -> str:
    """Render a ``{group: texts}`` map into labelled sections for a prompt."""
    sections: list[str] = []
    for group, texts in texts_by_group.items():
        sections.append(f"--- {group.value} ---")
        sections.extend(f"  - {text}" for text in texts)
    return "\n".join(sections) if sections else "No relevant content found."


def _snippet_chunk(text: str, max_chars: int = 350) -> str:
    """Cap a retrieved RAG passage to max_chars while preserving clarity.
    
    OPTIMIZATION: Default reduced from 600 → 350 chars to save tokens while
    preserving key information. Most key sentences fit within 200-300 chars.
    """
    cleaned = " ".join(text.split()).strip()
    if len(cleaned) <= max_chars:
        return cleaned
    truncated = cleaned[:max_chars].rsplit(" ", 1)[0]
    return f"{truncated}..."


def format_evidence(evidence: list[EvidenceChunk], max_chars: int = 350, compact: bool = True) -> str:
    """Render retrieved evidence chunks into a prompt section.
    
    Args:
        evidence: List of evidence chunks to format
        max_chars: Max characters per chunk (default 350, optimized for token efficiency)
        compact: If True, use ultra-compact format to save tokens (default True)
    
    OPTIMIZATION: Compact mode is now default, saving ~35-40% tokens in evidence sections.
    Standard format preserved for backward compatibility when explicitly requested.
    """
    if not evidence:
        return "No evidence retrieved."
    
    if compact:
        # Ultra-compact format: [E1] doc_name p.X (score) "text..."
        lines: list[str] = []
        for j, chunk in enumerate(evidence, start=1):
            page = f" p.{chunk.page}" if chunk.page is not None else ""
            text = _snippet_chunk(chunk.text, max_chars=max_chars)
            # Shorten doc_name if too long
            doc = chunk.doc_name if len(chunk.doc_name) < 30 else chunk.doc_name[:27] + "..."
            lines.append(f"[E{j}] {doc}{page} ({chunk.score:.2f}): {text}")
        return "\n".join(lines)
    else:
        # Standard format (preserved for compatibility)
        lines: list[str] = []
        for j, chunk in enumerate(evidence, start=1):
            page = f"  page={chunk.page}" if chunk.page is not None else ""
            text = _snippet_chunk(chunk.text, max_chars=max_chars)
            lines.append(
                f"[E{j}] source={chunk.doc_name!r}{page}  score={chunk.score:.3f}\n"
                f"    {text}"
            )
        return "\n".join(lines)


def all_texts(texts_by_group: dict[Group, list[str]]) -> list[str]:
    """Flatten a ``{group: texts}`` map to a de-duplicated list of texts."""
    out: list[str] = []
    seen: set[str] = set()
    for texts in texts_by_group.values():
        for text in texts:
            if text not in seen:
                seen.add(text)
                out.append(text)
    return out


def compress_query(
    texts: list[str],
    prefix: str = "",
    max_chars: int = 1800,
) -> str:
    """Smartly build a RAG query capped under ``max_chars``.

    De-duplicates texts, cleans whitespace, and accumulates items up to
    ``max_chars`` without breaking mid-word.
    """
    prefix_clean = " ".join(prefix.split()).strip()
    available = max_chars - (len(prefix_clean) + 3 if prefix_clean else 0)
    if available <= 0:
        return prefix_clean[:max_chars]

    items: list[str] = []
    seen: set[str] = set()
    current_len = 0

    for raw in texts:
        cleaned = " ".join(raw.split()).strip()
        if not cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        added_len = len(cleaned) + (3 if items else 0)
        if current_len + added_len > available:
            rem = available - current_len - (3 if items else 0)
            if rem > 20:
                truncated = cleaned[:rem].rsplit(" ", 1)[0]
                if truncated:
                    items.append(truncated)
            break
        items.append(cleaned)
        current_len += added_len

    body = " | ".join(items)
    if prefix_clean and body:
        return f"{prefix_clean} | {body}"
    return prefix_clean or body


# ---------------------------------------------------------------------------
# Abstract base
# ---------------------------------------------------------------------------


class CheckAgent(ABC):
    """Interface for every MLR check.

    Subclasses set the class-level metadata and implement (or inherit) ``run``.
    """

    id: str
    review_area: str
    sub_category: str
    title: str
    applicable_material_types: set[MaterialType]
    target_groups: set[Group]
    source_doc_types: set[SourceDoc]

    # Always-run flag for whole-document checks that should execute regardless
    # of detected content groups (e.g., red flags, quality rules)
    always_run: ClassVar[bool] = False

    def __init_subclass__(cls, **kwargs):
        """Validate that every concrete agent declares routing criteria.

        This ensures agents either declare target_groups (content-specific checks)
        or set always_run=True (whole-document checks). Catches routing omissions
        at import time rather than runtime.
        """
        super().__init_subclass__(**kwargs)

        # Skip validation for abstract intermediate classes
        # Check if class is abstract by looking for abstract methods
        if (
            ABC in cls.__bases__
            or hasattr(cls, "__abstractmethods__")
            and cls.__abstractmethods__
        ):
            return

        # Skip if this is a base/intermediate class
        if cls.__name__ in (
            "GroundedCheckAgent",
            "RuleBatchAgent",
        ):
            return

        # Every concrete agent must declare target_groups OR set always_run
        has_target_groups = (
            hasattr(cls, "target_groups")
            and cls.target_groups is not None
            and len(cls.target_groups) > 0
        )
        is_always_run = hasattr(cls, "always_run") and cls.always_run is True

        if not has_target_groups and not is_always_run:
            raise TypeError(
                f"{cls.__name__} must declare non-empty target_groups "
                f"or set always_run=True. This ensures proper agent routing."
            )

    @abstractmethod
    async def run(self, ctx: ReviewContext, svc: Services) -> CheckResult:
        """Execute the check against the review context and return a result."""
        raise NotImplementedError


# ---------------------------------------------------------------------------
# Default LLM + RAG flow
# ---------------------------------------------------------------------------


def build_assessment_system_prompt(specialty: str, focus: str) -> str:
    """Build a per-sentence verdict system prompt with a domain specialisation.

    The check-independent rules live in ``prompts/assessment_rules.md`` (version
    controlled); the per-check specialty/focus is appended last so the rules form
    a stable, cache-friendly prefix shared across every check.
    """
    rules = load_prompt("assessment_rules")
    return f"{rules}\n\nFor THIS check, you specialise {specialty}. {focus}"


_UNVERIFIED_NOTE = "Cited evidence could not be verified verbatim in the retrieved sources"


def unverified_reason(model_reason: str) -> str:
    """Reason for a 'supported' verdict downgraded because its quotes failed verification.

    Leads with why the item needs review; the model's original (now overridden)
    judgement follows as context, so the text never opens with "Supported".
    """
    detail = model_reason.strip().rstrip(".")
    if not detail or detail.lower() == "supported":
        return f"{_UNVERIFIED_NOTE} (the model judged it supported)."
    return f"{_UNVERIFIED_NOTE} (model's view: {detail})."


def _resolve_assessments(
    assessments: list[ContentAssessment], chunks: list[EvidenceChunk]
) -> None:
    """Verify each assessment's quotes; attach per-item provenance.

    A "supported" verdict whose quotes ALL fail verification is downgraded to
    "cannot_verify" - support the system cannot audit does not count.
    """
    for assessment in assessments:
        verified: list[Evidence] = []
        for quote in assessment.quotes:
            chunk = match_quote_to_chunk(quote, chunks)
            if chunk is not None:
                verified.append(
                    Evidence(
                        source_doc=chunk.doc_name,
                        snippet=quote,
                        page=chunk.page,
                        score=chunk.score,
                        section=chunk.section_name,
                        verified=True,
                        version=parse_version_token(chunk.doc_name),
                    )
                )
        assessment.evidence = verified
        if assessment.verdict == "supported" and assessment.quotes and not verified:
            assessment.verdict = "cannot_verify"
            assessment.reason = unverified_reason(assessment.reason)


def _aggregate_assessment_evidence(
    assessments: list[ContentAssessment], chunks: list[EvidenceChunk]
) -> list[Evidence]:
    """Union of per-item verified evidence (deduplicated, order preserved).

    When no assessment offered any quote at all, fall back to citing the top
    retrieved chunks (inherently verbatim) so the check still shows sources.
    """
    merged: list[Evidence] = []
    seen: set[tuple] = set()
    for assessment in assessments:
        for item in assessment.evidence:
            key = (item.source_doc, item.page, item.snippet)
            if key not in seen:
                seen.add(key)
                merged.append(item)
    if merged or any(a.quotes for a in assessments):
        return merged
    return _resolve_evidence([], chunks)


def _resolve_evidence(
    parsed: list[Evidence], chunks: list[EvidenceChunk]
) -> list[Evidence]:
    """Verify model quotes against retrieved chunks and attach provenance.

    A quote that matches a chunk verbatim gets that chunk's document, page,
    section, and score (plus a version parsed from the filename) and is marked
    ``verified``. Non-matching quotes are kept for transparency but carry no
    provenance. When the model offered no quotes at all, fall back to citing
    the top retrieved chunks themselves (inherently verbatim).
    """
    if not parsed:
        return [
            Evidence(
                source_doc=chunk.doc_name,
                snippet=chunk.text,
                page=chunk.page,
                score=chunk.score,
                section=chunk.section_name,
                verified=True,
                version=parse_version_token(chunk.doc_name),
            )
            for chunk in chunks[:3]
        ]

    resolved: list[Evidence] = []
    for entry in parsed:
        chunk = match_quote_to_chunk(entry.snippet, chunks)
        if chunk is not None:
            resolved.append(
                Evidence(
                    source_doc=chunk.doc_name,
                    snippet=entry.snippet,
                    page=chunk.page,
                    score=chunk.score,
                    section=chunk.section_name,
                    verified=True,
                    version=parse_version_token(chunk.doc_name),
                )
            )
        else:
            resolved.append(
                Evidence(
                    source_doc=entry.source_doc,
                    snippet=entry.snippet,
                    page=None,
                    score=0.0,
                    verified=False,
                )
            )
    return resolved


def _source_match_is_false(raw: str) -> bool:
    """True only if the verdict explicitly reports ``source_matches_product`` false.

    Tolerant of surrounding text/markdown; when the field is absent we return
    False so the guardrail never fires on a missing signal.
    """
    match = re.search(
        r'"source_matches_product"\s*:\s*(true|false)', raw, re.IGNORECASE
    )
    return match is not None and match.group(1).lower() == "false"


def _parse_confidence(data: dict[str, Any]) -> float:
    """Clamp the model's ``confidence`` to ``[0.0, 1.0]`` (default 0.0)."""
    try:
        return max(0.0, min(1.0, float(data.get("confidence", 0.0))))
    except (TypeError, ValueError):
        return 0.0


def _parse_flagged(data: dict[str, Any]) -> list[FlaggedContent]:
    """Parse the ``flagged_content`` array, skipping entries with no issue."""
    flagged_list: list[FlaggedContent] = []
    for raw_fc in data.get("flagged_content", []) or []:
        if not isinstance(raw_fc, dict):
            continue
        issue = str(raw_fc.get("issue", "")).strip()
        if not issue:
            continue
        flagged_list.append(
            FlaggedContent(text=str(raw_fc.get("text", "")).strip(), issue=issue)
        )
    return flagged_list


def _parse_assessments(data: dict[str, Any]) -> list[ContentAssessment]:
    """Parse the per-sentence ``content_assessments`` array (tolerant)."""
    assessments: list[ContentAssessment] = []
    for raw_a in data.get("content_assessments", []) or []:
        if not isinstance(raw_a, dict):
            continue
        content = str(raw_a.get("content", "")).strip()
        if not content:
            continue
        verdict = str(raw_a.get("verdict", "")).strip().lower()
        if verdict not in ("supported", "not_supported", "cannot_verify"):
            verdict = "cannot_verify"
        quotes_raw = raw_a.get("quotes")
        quotes = [
            str(q).strip()
            for q in (quotes_raw if isinstance(quotes_raw, list) else [])
            if str(q).strip()
        ]
        # Suggestions are only meaningful for flagged (not_supported) items.
        suggestion = (
            str(raw_a.get("suggestion", "")).strip()
            if verdict == "not_supported"
            else ""
        )
        try:
            confidence = max(0.0, min(100.0, float(raw_a.get("confidence", 0.0))))
        except (TypeError, ValueError):
            confidence = 0.0
        assessments.append(
            ContentAssessment(
                content=content,
                verdict=verdict,
                confidence=confidence,
                reason=str(raw_a.get("reason", "")).strip(),
                suggestion=suggestion,
                quotes=quotes,
            )
        )
    return assessments


class GroundedCheckAgent(CheckAgent):
    """Default LLM-driven, RAG-grounded check flow reused by all concrete agents."""

    _checklist_catalogue: list[tuple[int, str, str]] = []
    _checklist_mapping: dict[int, list[str]] = {}

    async def run(self, ctx: ReviewContext, svc: Services) -> CheckResult:
        """Gather this check's groups, evaluate, and record what was examined."""
        texts_by_group = ctx.texts_by_group(*self.target_groups)
        result = await self._evaluate(svc, texts_by_group)
        result.target_groups = sorted(g.value for g in self.target_groups)
        result.examined = {g.value: texts for g, texts in texts_by_group.items()}
        # Audit trail: record the exact RAG query for grounded checks with content.
        if texts_by_group and any(s != SourceDoc.NONE for s in self.source_doc_types):
            result.retrieval_query = self._get_effective_retrieval_query(texts_by_group)


        return result

    async def _evaluate(
        self, svc: Services, texts_by_group: dict[Group, list[str]]
    ) -> CheckResult:
        """Standard flow: no content -> NOT_APPLICABLE; else retrieve + LLM verdict."""
        if not texts_by_group:
            return self._empty_result(
                CheckStatus.NOT_APPLICABLE,
                "No relevant content found for this check.",
            )

        real_sources = {s for s in self.source_doc_types if s != SourceDoc.NONE}
        evidence: list[EvidenceChunk] = []
        if real_sources:
            evidence, early = await self._retrieve_evidence(
                svc, texts_by_group, real_sources
            )
            if early is not None:
                return early

        raw, result = await self._request_verdict(
            svc, texts_by_group, evidence, real_sources
        )
        if raw is None:
            return result

        if evidence:
            evidence = await self._with_quoted_passages(svc, raw, evidence)
            self._apply_provenance(result, evidence)
        self._apply_source_match_guardrail(result, raw, real_sources)
        return result

    async def _retrieve_evidence(
        self,
        svc: Services,
        texts_by_group: dict[Group, list[str]],
        real_sources: set[SourceDoc],
    ) -> tuple[list[EvidenceChunk], CheckResult | None]:
        """Retrieve grounding evidence; return ``(evidence, early_result)``.

        ``early_result`` is a NEEDS_REVIEW result to surface immediately when no
        evidence could be retrieved, else ``None``.
        """
        query = self._get_effective_retrieval_query(texts_by_group)
        
        # Log RAG query hash for determinism debugging
        import hashlib
        query_hash = hashlib.sha256(query.encode()).hexdigest()[:12]
        log.debug(
            "[%s] RAG query hash: %s, length: %d, preview: %s",
            self.id,
            query_hash,
            len(query),
            query[:80] + "..." if len(query) > 80 else query,
        )
        
        evidence: list[EvidenceChunk] = []
        errors = 0

        async def _fetch_source(src: SourceDoc) -> tuple[list[EvidenceChunk], bool]:
            try:
                with log_timing("rag_retrieval", check=self.id, source=src.value):
                    res = await svc.rag.retrieve(
                        query=query,
                        source_doc=src,
                        top_k=svc.settings.rag_top_k,
                    )
                    return res, False
            except Exception:
                log.exception("[%s] RAG retrieval failed for source %s.", self.id, src)
                return [], True

        # Sort source types canonically so asyncio.gather always fires tasks in
        # the same order regardless of how the agent's set was constructed.
        retrieved_results = await asyncio.gather(
            *[_fetch_source(src) for src in sorted(real_sources, key=lambda s: s.value)]
        )
        for chunk_list, failed in retrieved_results:
            if failed:
                errors += 1
            evidence.extend(chunk_list)

        # Deduplicate evidence chunks by content text and substring overlap
        normalized_chunks = []
        for chunk in evidence:
            norm = " ".join(chunk.text.split()).strip().lower()
            # Clean punctuation for a more robust substring check
            norm_clean = re.sub(r'[^\w\s]', '', norm)
            normalized_chunks.append((chunk, norm, norm_clean))

        deduped_evidence = []
        for i, (chunk_a, norm_a, clean_a) in enumerate(normalized_chunks):
            # Check if this chunk is a duplicate, near-duplicate, or a substring of any other chunk with a higher or equal score
            is_redundant = False
            for j, (chunk_b, norm_b, clean_b) in enumerate(normalized_chunks):
                if i == j:
                    continue
                # If chunk_b is longer and contains chunk_a as a substring
                if len(clean_b) > len(clean_a) and clean_a in clean_b:
                    is_redundant = True
                    break
                # If they are near-duplicates
                elif clean_a == clean_b:
                    # Keep the one with the higher score, or if scores are equal, the first one (lower index)
                    if chunk_b.score > chunk_a.score or (chunk_b.score == chunk_a.score and j < i):
                        is_redundant = True
                        break
            
            if not is_redundant:
                deduped_evidence.append(chunk_a)
        
        evidence = deduped_evidence

        # Stable-sort the merged evidence by (score descending, doc_name, page, section_name, text)
        # so that the prompt ordering is deterministic across all runs with the
        # same RAG results, regardless of set or asyncio.gather completion order.
        # Additional tie-breakers (section_name, text) ensure full determinism when
        # multiple chunks have identical (score, doc_name, page).
        evidence.sort(key=lambda c: (
            -c.score,
            c.doc_name,
            c.page or 0,
            c.section_name,
            c.text
        ))
        
        # Log evidence hash for determinism debugging
        evidence_hash = _evidence_hash(evidence)
        log.debug(
            "[%s] RAG evidence hash: %s, chunks: %d",
            self.id,
            evidence_hash,
            len(evidence),
        )
        
        if not evidence:
            reason = (
                "Evidence retrieval failed; manual review required."
                if errors
                else "No supporting evidence found in the source documents; "
                "manual review required."
            )
            return evidence, self._empty_result(CheckStatus.NEEDS_REVIEW, reason)
        return evidence, None

    async def _with_quoted_passages(
        self, svc: Services, raw: str, evidence: list[EvidenceChunk]
    ) -> list[EvidenceChunk]:
        """Add the source passages behind quotes the model cited but retrieval missed.

        The check's own query often doesn't surface every passage the model
        quotes. For each cited quote not found in ``evidence``, search this
        check's (product-scoped) sources for the quote itself and keep only a
        passage that contains it verbatim - verification and provenance then
        work exactly as for any retrieved chunk. A lookup failure changes nothing.
        """
        try:
            data = self._verdict_json(raw)
        except Exception:  # noqa: BLE001 - unparseable output is handled downstream
            return evidence
        quotes: list[str] = []
        for item in data.get("findings", []) or []:
            if isinstance(item, dict):
                quotes += [str(q) for q in item.get("evidence_quotes") or []]
        for item in data.get("content_assessments", []) or []:
            if isinstance(item, dict):
                quotes += [str(q) for q in item.get("quotes") or []]
        missing = [
            q for q in dict.fromkeys(q.strip() for q in quotes)
            if q and match_quote_to_chunk(q, evidence) is None
        ][:_MAX_QUOTE_LOOKUPS]
        sources = [s for s in self.source_doc_types if s != SourceDoc.NONE]
        if not missing or not sources:
            return evidence

        async def _find(quote: str) -> EvidenceChunk | None:
            for source in sources:
                try:
                    chunks = await svc.rag.retrieve(query=quote, source_doc=source, top_k=3)
                except Exception:  # noqa: BLE001 - a failed lookup must not fail the check
                    log.warning("[%s] quote lookup failed for source %s", self.id, source)
                    continue
                chunk = match_quote_to_chunk(quote, chunks)
                if chunk is not None:
                    return chunk
            return None

        added: list[EvidenceChunk] = []
        for chunk in await asyncio.gather(*(_find(q) for q in missing)):
            if chunk is not None and chunk not in evidence and chunk not in added:
                added.append(chunk)
        if added:
            log.info("[%s] verified cited quote(s) via targeted lookup: %d passage(s) added",
                     self.id, len(added))
        return evidence + added

    async def _request_verdict(
        self,
        svc: Services,
        texts_by_group: dict[Group, list[str]],
        evidence: list[EvidenceChunk],
        real_sources: set[SourceDoc],
    ) -> tuple[str | None, CheckResult]:
        """Call the LLM and parse the verdict.

        Returns ``(raw, result)``. On an LLM or parse failure ``raw`` is ``None``
        and ``result`` is the early-return result to surface; otherwise ``raw`` is
        the model response and ``result`` is the parsed verdict.
        """
        try:
            system_prompt, user_prompt = self._build_verdict_prompt(
                texts_by_group, evidence
            )
            # Grounded checks must verify against a same-product source; inject the
            # product-match rule + field so it reaches every agent's prompt.
            if real_sources:
                system_prompt = (
                    f"{system_prompt}\n\n{load_prompt('verification_addendum')}"
                )
            raw = await (svc.check_llm or svc.llm).complete(
                system=system_prompt,
                user=user_prompt,
                json_mode=True,
                seed=svc.check_seed,
            )
        except Exception:
            log.exception("[%s] LLM verdict call failed - returning ERROR.", self.id)
            return None, self._empty_result(
                CheckStatus.ERROR, "LLM verdict call failed; manual review required."
            )

        try:
            return raw, self._parse_verdict(raw)
        except Exception:
            # Log the raw response for diagnostics; keep the user message generic.
            log.exception(
                "[%s] Failed to parse LLM verdict - returning NEEDS_REVIEW. "
                "Raw response (truncated): %s",
                self.id,
                raw[:300],
            )
            return None, self._empty_result(
                CheckStatus.NEEDS_REVIEW,
                "The automated result could not be interpreted; manual review required.",
            )

    def _apply_provenance(
        self, result: CheckResult, evidence: list[EvidenceChunk]
    ) -> None:
        """Attach verified provenance to ``result``; downgrade an unaudited PASS.

        The model's quotes only acquire document/page/section/score when they
        literally appear in a retrieved chunk - provenance is copied from that
        chunk, never trusted from the model.
        """
        if result.assessments:
            _resolve_assessments(result.assessments, evidence)
            derived_flags = [
                FlaggedContent(text=a.content, issue=a.reason)
                for a in result.assessments
                if a.verdict == "not_supported"
            ]
            if derived_flags:
                result.flagged_content = derived_flags
            result.evidence = _aggregate_assessment_evidence(
                result.assessments, evidence
            )
        else:
            result.evidence = _resolve_evidence(result.evidence, evidence)
        result.retrieval_confidence = max(
            (e.score for e in result.evidence if e.verified), default=0.0
        )
        # A PASS resting only on quotes that failed verification is not a PASS -
        # the citations cannot be audited.
        if result.status == CheckStatus.PASS and not any(
            e.verified for e in result.evidence
        ):
            log.info(
                "[%s] PASS downgraded: no model quote verified against the "
                "retrieved source text.",
                self.id,
            )
            result.status = CheckStatus.NEEDS_REVIEW
            result.rationale = (
                f"{unverified_reason(result.rationale)} Manual review required."
            )

    def _apply_source_match_guardrail(
        self, result: CheckResult, raw: str, real_sources: set[SourceDoc]
    ) -> None:
        """Force FAIL when evidence is for a different product/molecule.

        A grounded check cannot be validated against a source document for a
        DIFFERENT product. If the model reports the evidence is not for this
        product, the correct source is missing -> force FAIL (never PASS an
        unverified claim), keeping the (mismatched) evidence for the reviewer.
        """
        if real_sources and _source_match_is_false(raw):
            log.info(
                "[%s] Source evidence is not for the promotional product; forcing FAIL.",
                self.id,
            )
            result.status = CheckStatus.FAIL
            result.rationale = (
                "Could not validate this content: no source document for the "
                "promotional product/molecule was available, so its claims could "
                "not be verified."
            )

    # ------------------------------------------------------------------
    # Overridable builders
    # ------------------------------------------------------------------

    def _build_retrieval_query(self, texts_by_group: dict[Group, list[str]]) -> str:
        """Build the RAG query from this check's relevant texts. Overridable."""
        return compress_query(all_texts(texts_by_group), max_chars=800)

    def _get_effective_retrieval_query(self, texts_by_group: dict[Group, list[str]]) -> str:
        """Centrally cap and compress the RAG query to optimize token usage."""
        query = self._build_retrieval_query(texts_by_group)
        if len(query) > 800:
            prefix = query.split(":", 1)[0] if ":" in query else ""
            prefix = prefix.strip()
            query = compress_query(all_texts(texts_by_group), prefix=prefix, max_chars=800)
        return query

    def _build_verdict_prompt(
        self, texts_by_group: dict[Group, list[str]], evidence: list[EvidenceChunk]
    ) -> tuple[str, str]:
        """Build ``(system, user)`` verdict messages. Overridable per check.
        
        OPTIMIZATION: Uses compact evidence format by default to save tokens.
        """
        user_prompt = (
            f"CHECK: {self.title}\n"
            "\n"
            "=== PROMOTIONAL CONTENT (by group) ===\n"
            f"{format_texts_by_group(texts_by_group)}\n"
            "\n"
            "=== SOURCE EVIDENCE ===\n"
            f"{format_evidence(evidence, compact=True)}\n"
            "\n"
            "Assess the promotional content against the source evidence and return "
            "your verdict as a JSON object."
        )
        return load_prompt("verdict_system"), user_prompt

    def _parse_verdict(self, raw: str) -> CheckResult:
        """Parse the LLM verdict JSON into a :class:`CheckResult` (tolerant)."""
        data = self._verdict_json(raw)
        return CheckResult(
            check_id=self.id,
            review_area=self.review_area,
            sub_category=self.sub_category,
            title=self.title,
            status=self._parse_status(data),
            confidence=_parse_confidence(data),
            rationale=str(data.get("rationale", "")).strip(),
            evidence=self._parse_evidence(data),
            flagged_content=_parse_flagged(data),
            assessments=_parse_assessments(data),
        )

    @staticmethod
    def _verdict_json(raw: str) -> dict[str, Any]:
        """Extract the JSON object from a raw model response (tolerant of fences)."""
        # Strip markdown code fences. A single linear pass over each ``` (with an
        # optional `json` tag) avoids the polynomial backtracking of an
        # alternation where both branches start with ``\s*``; surrounding
        # whitespace is handled by ``strip()`` and json.loads, which ignore it.
        cleaned = re.sub(r"```(?:json)?", "", raw).strip()
        try:
            return json.loads(cleaned)
        except json.JSONDecodeError as exc:
            match = re.search(r"\{.*\}", cleaned, re.DOTALL)
            if match:
                return json.loads(match.group())
            raise ValueError(
                f"No JSON object found in LLM response: {cleaned[:200]}"
            ) from exc

    def _parse_status(self, data: dict[str, Any]) -> CheckStatus:
        """Map the model's ``status`` to a :class:`CheckStatus` (default NEEDS_REVIEW)."""
        raw_status = str(data.get("status", "NEEDS_REVIEW")).upper()
        try:
            return CheckStatus[raw_status]
        except KeyError:
            log.warning(
                "[%s] Unrecognised status %r - defaulting to NEEDS_REVIEW.",
                self.id,
                raw_status,
            )
            return CheckStatus.NEEDS_REVIEW

    def _parse_evidence(self, data: dict[str, Any]) -> list[Evidence]:
        """Parse the ``evidence`` array, skipping malformed entries."""
        evidence_list: list[Evidence] = []
        for raw_ev in data.get("evidence", []) or []:
            if not isinstance(raw_ev, dict):
                continue
            quote = str(raw_ev.get("quote") or raw_ev.get("snippet") or "").strip()
            if not quote:
                continue
            try:
                evidence_list.append(
                    Evidence(
                        source_doc=str(raw_ev.get("source_doc", "")),
                        snippet=quote,
                        page=raw_ev.get("page"),
                        score=float(raw_ev.get("score", 0.0)),
                    )
                )
            except (TypeError, ValueError):
                log.debug("[%s] Skipping malformed evidence entry: %r", self.id, raw_ev)
        return evidence_list

    def _empty_result(self, status: CheckStatus, rationale: str) -> CheckResult:
        """Build a result with no evidence/flags (e.g. nothing to check)."""
        return CheckResult(
            check_id=self.id,
            review_area=self.review_area,
            sub_category=self.sub_category,
            title=self.title,
            status=status,
            rationale=rationale,
        )


# ---------------------------------------------------------------------------
# Multi-finding support for enhanced medical agent architecture
# ---------------------------------------------------------------------------


def parse_findings_from_llm(
    raw: str, chunks: list[EvidenceChunk], agent_id: str
) -> list:
    """Parse LLM response into Finding objects with verified evidence.

    Expected JSON format:
    {
      "findings": [
        {
          "item_key": "indication_exactness",
          "promotional_text": "...",
          "verdict": "not_supported",
          "severity": "critical",
          "rationale": "...",
          "suggestion": "...",
          "evidence_quotes": ["..."],
          "source_matches_product": true,
          "confidence": 0.85
        }
      ]
    }

    Each finding's evidence quotes are verified verbatim against chunks.
    Unverified quotes are removed; findings with no verified evidence are
    downgraded as needed.
    """
    from mlr_backend.agents.models import Finding, VerifiedEvidence, Verdict, Severity

    try:
        # Extract JSON (handle markdown fences)
        cleaned = re.sub(r"```(?:json)?", "", raw).strip()
        try:
            data = json.loads(cleaned)
        except json.JSONDecodeError:
            match = re.search(r"\{.*\}", cleaned, re.DOTALL)
            if match:
                data = json.loads(match.group())
            else:
                raise ValueError(f"No JSON found in response: {cleaned[:200]}")

        findings = []
        for raw_finding in data.get("findings", []):
            if not isinstance(raw_finding, dict):
                continue

            promo_text = str(raw_finding.get("promotional_text", "")).strip()
            if not promo_text:
                continue

            # Parse verdict
            verdict_str = str(raw_finding.get("verdict", "cannot_verify")).lower()
            try:
                verdict = Verdict(verdict_str)
            except ValueError:
                log.warning(
                    "[%s] Unknown verdict %r, defaulting to cannot_verify",
                    agent_id,
                    verdict_str,
                )
                verdict = Verdict.CANNOT_VERIFY

            # Parse severity
            severity_str = str(raw_finding.get("severity", "medium")).lower()
            try:
                severity = Severity(severity_str)
            except ValueError:
                log.warning(
                    "[%s] Unknown severity %r, defaulting to medium",
                    agent_id,
                    severity_str,
                )
                severity = Severity.MEDIUM

            # Verify evidence quotes
            citations = []
            unverified_quotes: list[str] = []
            for quote in raw_finding.get("evidence_quotes", []):
                quote_str = str(quote).strip()
                if not quote_str:
                    continue

                chunk = match_quote_to_chunk(quote_str, chunks)
                if chunk is None:
                    unverified_quotes.append(quote_str)
                else:
                    citations.append(
                        VerifiedEvidence(
                            quote=quote_str,
                            doc_id=chunk.doc_name,
                            page=chunk.page,
                            section=chunk.section_name,
                            chunk_id=getattr(chunk, "id", ""),
                            retrieval_score=chunk.score,
                            verified_verbatim=True,
                            version=parse_version_token(chunk.doc_name),
                        )
                    )

            # Downgrade supported verdict if no evidence verified
            if (
                verdict == Verdict.SUPPORTED
                and raw_finding.get("evidence_quotes")
                and not citations
            ):
                verdict = Verdict.CANNOT_VERIFY
                downgraded = True
            else:
                downgraded = False

            # Parse source_matches_product (can be true, false, or missing/None)
            source_match = raw_finding.get("source_matches_product")
            if source_match is not None:
                source_match = bool(source_match)

            findings.append(
                Finding(
                    item_key=str(raw_finding.get("item_key", "unknown")),
                    promotional_text=promo_text,
                    verdict=verdict,
                    severity=severity,
                    rationale=(
                        unverified_reason(str(raw_finding.get("rationale", "")))
                        if downgraded
                        else str(raw_finding.get("rationale", "")).strip()
                    ),
                    suggestion=str(raw_finding.get("suggestion", "")).strip(),
                    citations=citations,
                    confidence=_clamp_confidence(raw_finding.get("confidence", 0.0)),
                    source_matches_product=source_match,
                    unverified_quotes=unverified_quotes,
                )
            )

        return findings

    except Exception as exc:
        log.exception("[%s] Failed to parse findings from LLM response", agent_id)
        # Return empty findings; caller will handle as NEEDS_REVIEW
        return []


def _clamp_confidence(value: Any) -> float:
    """Clamp confidence to [0.0, 1.0]."""
    try:
        return max(0.0, min(1.0, float(value)))
    except (TypeError, ValueError):
        return 0.0


def apply_product_match_guardrail(findings: list) -> None:
    """Force FAIL verdict when evidence is for wrong product/molecule.

    If any finding has ``source_matches_product=False``, that finding's
    verdict is forced to NOT_SUPPORTED with CRITICAL severity. This ensures
    we never PASS a claim validated against evidence for a different product.

    Mutates findings in-place.
    """
    from mlr_backend.agents.models import Verdict, Severity

    for finding in findings:
        if finding.source_matches_product is False:
            finding.verdict = Verdict.NOT_SUPPORTED
            finding.severity = Severity.CRITICAL
            finding.rationale += (
                " [CRITICAL: Evidence retrieved is for a different product/molecule; "
                "cannot validate this claim without correct source.]"
            )


def build_multi_finding_result(
    agent_id: str,
    review_area: str,
    sub_category: str,
    title: str,
    findings: list,
    target_groups: list[str],
    examined: dict[str, list[str]],
    retrieval_query: str = "",
) -> CheckResult:
    """Build a CheckResult from findings using the enhanced pattern.

    Computes overall status via rollup, generates summary, and populates
    both new (findings) and legacy (rationale, evidence) fields for
    backward compatibility.
    """
    from mlr_backend.agents.models import (
        aggregate_findings_confidence,
        build_findings_rationale,
        checklist_number,
        rollup_findings_status,
        Verdict,
    )

    status = rollup_findings_status(findings)

    # Compute retrieval_confidence from best verified evidence across all findings
    best_score = 0.0
    for finding in findings:
        for citation in finding.citations:
            if citation.verified_verbatim:
                best_score = max(best_score, citation.retrieval_score)

    # Legacy evidence: union of all citations (convert to Evidence format)
    legacy_evidence = []
    seen_quotes = set()
    for finding in findings:
        for citation in finding.citations:
            if citation.quote not in seen_quotes:
                seen_quotes.add(citation.quote)
                legacy_evidence.append(
                    Evidence(
                        source_doc=citation.doc_id,
                        snippet=citation.quote,
                        page=citation.page,
                        score=citation.retrieval_score,
                        section=citation.section,
                        verified=citation.verified_verbatim,
                        version=citation.version,
                    )
                )

    # Legacy flagged_content: findings with NOT_SUPPORTED verdict
    legacy_flagged = [
        FlaggedContent(text=f.promotional_text, issue=f.rationale)
        for f in findings
        if f.verdict == Verdict.NOT_SUPPORTED
    ]

    # Legacy assessments: map findings to ContentAssessment objects
    legacy_assessments = []
    for f in findings:
        legacy_assessments.append(
            ContentAssessment(
                content=f.promotional_text,
                verdict=(
                    f.verdict.value if hasattr(f.verdict, "value") else str(f.verdict)
                ),
                confidence=f.confidence * 100.0,  # model maps 0-1 to 0-100
                reason=f.rationale,
                suggestion=f.suggestion,
                quotes=[c.quote for c in f.citations] + list(f.unverified_quotes),
                checklist_id=checklist_number(f.item_key),
                evidence=[
                    Evidence(
                        source_doc=c.doc_id,
                        snippet=c.quote,
                        page=c.page,
                        score=c.retrieval_score,
                        section=c.section,
                        verified=c.verified_verbatim,
                        version=c.version,
                    )
                    for c in f.citations
                ],
            )
        )

    return CheckResult(
        check_id=agent_id,
        review_area=review_area,
        sub_category=sub_category,
        title=title,
        status=status,
        rationale=build_findings_rationale(findings),
        confidence=aggregate_findings_confidence(findings),
        retrieval_confidence=best_score,
        evidence=legacy_evidence,
        flagged_content=legacy_flagged,
        assessments=legacy_assessments,
        target_groups=target_groups,
        examined=examined,
        retrieval_query=retrieval_query,
    )


# ---------------------------------------------------------------------------
# Legal-specific agent extensions
# ---------------------------------------------------------------------------


def _evidence_hash(evidence: list[EvidenceChunk]) -> str:
    """Compute deterministic hash of RAG evidence for debugging."""
    import hashlib
    # Sort evidence by (score, doc_name, page, text) and hash the concatenation
    sorted_evidence = sorted(
        evidence,
        key=lambda c: (-c.score, c.doc_name, c.page or 0, c.section_name, c.text)
    )
    evidence_str = ""
    for chunk in sorted_evidence[:10]:  # Hash first 10 chunks to keep it manageable
        evidence_str += f"{chunk.score:.4f}|{chunk.doc_name}|{chunk.page or 0}|{chunk.text[:100]}\n"
    return hashlib.sha256(evidence_str.encode()).hexdigest()[:12]
