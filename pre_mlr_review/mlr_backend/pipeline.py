"""Review orchestrator: extract -> classify -> fan-out checks -> assemble report.

Pure async logic. It reports progress and the final report back through the
injected :class:`JobStore`, but is otherwise decoupled from FastAPI.

Cross-Page Duplicate Detection:
--------------------------------
Identical/near-identical content appearing on multiple pages (e.g., repeated
footer metadata like "NVA-US-0042 (cid:127) Date of preparation: 2024") is
detected and processed only ONCE before agent checks, then replicated back to
all original occurrences with preserved page numbers and bboxes.

Key design principles:
1. Metadata vs. Clinical Content Distinction:
   - Document metadata (IDs, dates, page numbers) can be safely deduplicated
   - Clinical numbers (dosages, percentages, measurements) must NEVER merge
     across different values (10 mg ≠ 20 mg, 30% ≠ 40%)

2. Location Preservation:
   - text_locations map tracks all (page, bbox) tuples for each text
   - After deduplication, assessments/findings are replicated to all original
     occurrences preserving their distinct page numbers

3. Agent Transparency:
   - Agents see deduplicated content (process once)
   - Final report contains all original occurrences with their page mappings
   - Deduplication is logged for monitoring

4. Safety Guarantees:
   - Number extraction ensures clinical values match exactly
   - Conservative similarity threshold (0.95) prevents false merges
   - Existing RAG, checklist, and reporting workflows unchanged
"""

from __future__ import annotations

import asyncio
import dataclasses
import logging
import re
from collections.abc import Callable
from datetime import datetime, timezone
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any

from mlr_backend.agents.base import CheckAgent, CheckResult, ChecklistResult, ContentAssessment, FlaggedContent
from mlr_backend.agents.context import ReviewContext
from mlr_backend.classification.groups import Group
from mlr_backend.core.cms_context import CmsGroundingRagClient, parse_cms_context
from mlr_backend.core.cms_request_handler import DEFAULT_CMS_PROVIDERS, PreMlrRequestHandler
from mlr_backend.core.enums import SourceDoc
from mlr_backend.rag.client import EvidenceChunk
from mlr_backend.agents.registry import get_agents_for, get_relevant_agents
from mlr_backend.agents.services import Services
from mlr_backend.audit.store import AuditStore
from mlr_backend.classification.dispatcher import classify_document
from mlr_backend.core.enums import CheckStatus, JobStatus, MaterialType, ReviewScope
from mlr_backend.core.job_store import JobStore
from mlr_backend.core.prompts import prompt_version
from mlr_backend.core.timing import capture_timing, log_timing
from mlr_backend.ingestion.pdf_extractor import ContentBlock, extract_blocks
from mlr_backend.ingestion.style_facts import extract_style_facts
from mlr_backend.llm.client import (
    diff_token_usage,
    get_token_usage,
    reset_token_usage,
    snapshot_token_usage,
)
from mlr_backend.rag.scope import ProductScopedRagClient, discover_documents
from mlr_backend.reporting.report import build_report

log = logging.getLogger(__name__)


def _routing_groups(
    groups: dict[Group, list[str]], style_facts: list[str] | None
) -> set[Group]:
    """Content groups used to pick agents: the classifier's, plus style formatting.

    The classifier never emits ``STYLE_FORMATTING`` - it is filled from the
    extracted style facts - so without this the formatting checks never run.
    """
    routing = set(groups)
    if style_facts:
        routing.add(Group.STYLE_FORMATTING)
    return routing


def _now() -> str:
    """Current UTC time as an ISO-8601 string."""
    return datetime.now(timezone.utc).isoformat()


async def run_review(
    review_id: str,
    pdf_path: str,
    material_type: MaterialType,
    store: JobStore,
    services: Services,
    audit: AuditStore,
    scope: ReviewScope = ReviewScope.ALL,
    triggered_by: dict | None = None,
    blocks: list[ContentBlock] | None = None,
    document_name: str | None = None,
    style_facts: list[str] | None = None,
    cms_context: dict | None = None,
) -> None:
    """Run the full review and persist the report.

    Steps: extract blocks -> classify -> build ReviewContext -> run the
    applicable agents (restricted to ``scope``) concurrently -> build report ->
    ``store.save_report``. On unhandled failure, marks the job FAILED.

    When ``blocks`` is provided (content pre-extracted by an external service,
    e.g. video/image extraction), the local PDF extraction step is skipped and
    ``pdf_path`` may be empty; ``document_name`` must then be supplied. When
    ``style_facts`` is not provided and this is a local PDF review, style facts
    (fonts/sizes/colors) are extracted from ``pdf_path`` for the formatting/
    brand-compliance check.

    Every lifecycle step is also written to the immutable ``audit`` log. The
    ``review_completed`` record is written BEFORE ``save_report``, so a failed
    audit write (mandatory when Postgres is configured) prevents a COMPLETED
    state with no audit record.
    """
    document_name = document_name or Path(pdf_path).name
    is_pdf = blocks is None
    log.info("Review %s: starting for %r (submitted type=%s, scope=%s)",
             review_id, document_name, material_type.value, scope.value)
    try:
        store.set_status(review_id, JobStatus.RUNNING)
        reset_token_usage()  # per-review tally; inherited by the agent gather tasks
        audit.record(review_id, "review_created", {
            "document_name": document_name,
            "material_type": material_type.value,
            "scope": scope.value,
            "triggered_by": triggered_by,
        })

        pipeline_timing: dict[str, float] = {}

        if blocks is None:
            with capture_timing("extraction", review=review_id) as t_extract:
                blocks = extract_blocks(pdf_path)
            pipeline_timing["extraction_ms"] = round(t_extract.elapsed_ms, 1)
        log.info("Review %s: extracted %d block(s)", review_id, len(blocks))

        if style_facts is None and is_pdf and pdf_path:
            with capture_timing("style_facts", review=review_id) as t_style:
                try:
                    style_facts = extract_style_facts(pdf_path)
                except Exception:
                    style_facts = []
            pipeline_timing["style_facts_ms"] = round(t_style.elapsed_ms, 1)

        from mlr_backend.classification.cache import ClassificationCache
        with capture_timing("classification", review=review_id) as t_class:
            cache_instance = ClassificationCache(getattr(services.settings, "db_path", ":memory:"))
            try:
                classification = await classify_document(
                    blocks, services.llm, services.settings,
                    cache=cache_instance,
                )
            except TypeError:
                classification = await classify_document(
                    blocks, services.llm, services.settings,
                )
        pipeline_timing["classification_ms"] = round(t_class.elapsed_ms, 1)

        # The classifier detects the material type; the submitted value is only
        # a fallback when detection is inconclusive.
        detected_type = classification.material_type or material_type
        log.info(
            "Review %s: classified into %d group(s); detected material type=%s",
            review_id, len(classification.groups), detected_type.value,
        )
        ctx = ReviewContext(
            detected_type, document_name, classification.groups,
            style_facts=style_facts,
            text_locations=classification.text_locations,
            cms_context=cms_context,
        )

        if cms_context:
            cms_ctx = parse_cms_context(cms_context)
            grounded_rag = CmsGroundingRagClient(cms_ctx, delegate_rag=services.rag)
            scoped_rag = CachingRagClient(grounded_rag)
        else:
            cms_ctx = parse_cms_context(None)
            scoped_rag = CachingRagClient(services.rag)

        services = await _scope_services_to_product(
            review_id, services, classification.product.all_names()
        )
        services = Services(
            llm=services.llm,
            check_llm=services.check_llm,
            rag=scoped_rag,
            settings=services.settings,
            check_seed=getattr(services.settings, "check_seed", None),
        )

        # Get relevant agents based on detected content
        routing_groups = _routing_groups(classification.groups, style_facts)
        agents = get_relevant_agents(
            detected_groups=routing_groups,
            material_type=detected_type,
            scope=scope,
        )

        # Metrics for monitoring and debugging
        total_available = len(get_agents_for(detected_type, scope))
        total = len(agents)
        selection_ratio = total / total_available if total_available > 0 else 0

        log.info(
            "Review %s: Selected %d/%d agents (%.1f%%) for detected groups: %s",
            review_id, total, total_available, selection_ratio * 100,
            ', '.join(sorted(g.value for g in classification.groups.keys()))
        )

        # Canary: Warn if ratio suggests routing not working
        if selection_ratio > 0.9 and len(classification.groups) < 10:
            log.warning(
                "Review %s: Agent selection ratio unusually high (%.1f%%) - "
                "expected more filtering for %d detected groups",
                review_id, selection_ratio * 100, len(classification.groups)
            )

        store.set_progress(review_id, 0, total)
        log.info("Review %s: running %d check agent(s)", review_id, total)
        # Log first few agent IDs to verify deterministic ordering
        if agents:
            agent_ids = [agent.id for agent in agents[:5]]
            log.info("Review %s: First agents (deterministic order): %s", review_id, agent_ids)

        # Pre-compute deduplication once and reuse it across agents
        threshold = getattr(services.settings, "near_duplicate_similarity_threshold", 0.95)
        precomputed_dedup = {}
        for group, texts in ctx._groups.items():
            reps, mapping, location_mapping = group_duplicates(
                texts, threshold, ctx._text_locations
            )
            rep_map = {}
            for rep, originals in mapping.items():
                for orig in originals:
                    rep_map[orig] = rep
            precomputed_dedup[group] = {
                "reps": reps,
                "rep_map": rep_map,
                "location_mapping": location_mapping,
                "original_texts": list(texts),
            }

        # RAG queries are now fetched lazily during agent execution.
        # The CachingRagClient automatically deduplicates concurrent requests
        # via asyncio.Future, so multiple agents requesting the same (query, source, top_k)
        # will share a single remote call. This eliminates the prefetch overhead
        # (previously 95.5s for 53 queries with ~50% being unused) while preserving
        # the cache benefits for actually-needed queries.
        pipeline_timing["rag_prefetch_ms"] = 0.0
        log.info(
            "Review %s: RAG queries will be fetched lazily with automatic deduplication",
            review_id,
        )

        sem = asyncio.Semaphore(services.settings.max_concurrent_checks)
        done = 0

        async def _runner(agent: CheckAgent) -> CheckResult:
            nonlocal done
            result = await _run_agent(agent, ctx, services, sem, review_id, precomputed_dedup=precomputed_dedup)
            done += 1
            store.set_progress(review_id, done, total)
            log.info(
                "Review %s: [%d/%d] %s -> %s",
                review_id, done, total, agent.id, result.status.value,
            )
            return result

        # gather preserves agent order in the results list
        with capture_timing("agent_checks_total", review=review_id) as t_agents:
            results = list(await asyncio.gather(*(_runner(agent) for agent in agents)))
        pipeline_timing["agent_checks_ms"] = round(t_agents.elapsed_ms, 1)

        # Stage 3C: Evaluate CMS-mapped checks via PreMlrRequestHandler
        handler = PreMlrRequestHandler(services=services)
        active_features = list(DEFAULT_CMS_PROVIDERS)
        applicable_cms_checks = handler.identify_applicable_checks(detected_type, active_features)
        cms_outcomes = await handler.execute_checks(
            agents, ctx, cms_ctx, applicable_cms_checks, services=services
        )
        _integrate_cms_outcomes(results, cms_outcomes)

        # Log RAG cache statistics for debugging determinism and performance profiling
        if hasattr(services.rag, 'get_cache_stats'):
            cache_stats = services.rag.get_cache_stats()
            timing = cache_stats.get("timing", {})
            log.info(
                "Review %s: RAG cache stats - hits=%d, misses=%d, total=%d, hit_rate=%.1f%%, unique_queries=%d",
                review_id,
                cache_stats["hits"],
                cache_stats["misses"],
                cache_stats["total_queries"],
                cache_stats["hit_rate"] * 100,
                cache_stats["unique_queries"],
            )
            if timing:
                log.info(
                    "Review %s: RAG timing breakdown - cache_lookup=%.1fms, http_request=%.1fms, parsing=%.1fms",
                    review_id,
                    timing.get("cache_lookup_ms", 0),
                    timing.get("http_request_ms", 0),
                    timing.get("parsing_ms", 0),
                )

        report = _assemble_report(
            ctx, results, review_id=review_id, document_name=document_name,
            services=services, triggered_by=triggered_by,
            job=store.get_job(review_id),
            agent_selection_stats={
                "selected_count": len(agents),
                "total_available": total_available,
                "selection_ratio": selection_ratio,
                "detected_groups": sorted(g.value for g in routing_groups),
                "always_run_count": sum(1 for a in agents if getattr(a, 'always_run', False)),
            },
            pipeline_timing=pipeline_timing,
        )
        # Mandatory audit FIRST: if this write fails (Postgres configured), it
        # raises into the except below and the job is marked FAILED - no
        # COMPLETED state is persisted without its immutable audit record.
        audit.record(review_id, "review_completed", report)
        store.save_report(review_id, report)
        tokens = report.get("token_usage", {})
        log.info(
            "Review %s: completed in %.1fs, overall=%s, total_tokens=%d (input=%d, output=%d)",
            review_id,
            report.get("duration_seconds", 0.0),
            report["overall_status"],
            tokens.get("total", 0),
            tokens.get("input", 0),
            tokens.get("output", 0),
        )
    except Exception:  # noqa: BLE001
        # Any failure fails the job, not the server.
        # Log the technical detail; surface only a generic message to the user.
        log.exception("Review %s: failed", review_id)
        store.set_status(
            review_id,
            JobStatus.FAILED,
            error="The review could not be completed due to a system error. "
            "Please try again; if the problem persists, contact support.",
        )
        # Best-effort failure record (the audit DB itself may be the failure).
        try:
            audit.record(review_id, "review_failed", {"error": "system error"})
        except Exception:  # noqa: BLE001
            log.exception("Review %s: could not write review_failed audit", review_id)
    finally:
        # Target content is transient: delete the fetched/uploaded file once the
        # run is done (success or failure). Extracted text lives only in memory.
        # Block-based reviews have no local file (pdf_path is empty).
        if pdf_path:
            try:
                Path(pdf_path).unlink(missing_ok=True)
            except OSError:
                log.warning("Review %s: could not delete target file %s", review_id, pdf_path)


def _assemble_report(
    ctx: ReviewContext,
    results: list[CheckResult],
    *,
    review_id: str,
    document_name: str,
    services: Services,
    triggered_by: dict | None,
    job,
    agent_selection_stats: dict | None = None,
    pipeline_timing: dict[str, float] | None = None,
) -> dict:
    """Build the report and stamp run metadata (models, tokens, triggering user)."""
    created_at = job.created_at if job else _now()
    completed_at = _now()
    report = build_report(
        ctx, list(results),
        review_id=review_id, document_name=document_name,
        created_at=created_at, completed_at=completed_at,
    )
    report["token_usage"] = get_token_usage()
    report["prompt_version"] = prompt_version()
    report["models"] = {
        "llm_model": services.settings.llm_model,
        "check_model": services.settings.check_model or services.settings.llm_model,
    }
    # Record the effective reproducibility settings used for this run so that
    # repeated reviews can be compared against a known configuration.
    report["effective_settings"] = {
        "llm_model": getattr(services.settings, "llm_model", "unknown"),
        "check_model": getattr(services.settings, "check_model", "") or getattr(services.settings, "llm_model", "unknown"),
        "temperature": 0.0,
        "classification_seed": getattr(services.settings, "classification_seed", None),
        "check_seed": getattr(services.settings, "check_seed", None),
    }

    # Compute overall processing time
    try:
        t_start = datetime.fromisoformat(created_at)
        t_end = datetime.fromisoformat(completed_at)
        total_sec = (t_end - t_start).total_seconds()
        total_ms = round(total_sec * 1000.0, 1)
    except (ValueError, TypeError):
        total_sec = 0.0
        total_ms = 0.0

    report["processing_time_ms"] = total_ms
    report["duration_seconds"] = round(total_sec, 2)

    timing_summary = dict(pipeline_timing or {})
    timing_summary["total_ms"] = total_ms
    report["pipeline_timing"] = timing_summary

    if triggered_by and (triggered_by.get("id") or triggered_by.get("name")):
        report["triggered_by"] = {
            "id": triggered_by.get("id", ""),
            "name": triggered_by.get("name", ""),
            "at": created_at,  # when the user triggered it
        }
    if agent_selection_stats:
        report["agent_selection"] = agent_selection_stats

    if getattr(ctx, "cms_context", None):
        report["cms_context_received"] = True
        cms_ctx = parse_cms_context(ctx.cms_context)
        report["provider_statuses"] = {
            p: {
                "status": info.status.value,
                "reason": info.reason,
                "missing_tables": info.missing_tables,
            }
            for p, info in cms_ctx.provider_statuses.items()
        }
    else:
        report["cms_context_received"] = False

    return report


def _integrate_cms_outcomes(
    results: list[CheckResult],
    cms_outcomes: list[Any],
) -> None:
    """Merge PreMlrRequestHandler outcomes into the check results."""
    results_by_agent_id: dict[str, CheckResult] = {}
    for r in results:
        cid = getattr(r, "checklist_id", None)
        if cid:
            results_by_agent_id[str(cid).upper()] = r
        cid_match = re.search(r"plan_([a-z0-9_]+)", r.check_id)
        if cid_match:
            clean_id = cid_match.group(1).upper().replace("_", "-")
            results_by_agent_id[clean_id] = r
        results_by_agent_id[r.check_id.upper()] = r

    for o in cms_outcomes:
        agent_id_key = o.agent_id.upper()
        target_result = results_by_agent_id.get(agent_id_key)
        if target_result is None:
            status_val = o.status.lower()
            valid_statuses = [s.value for s in CheckStatus]
            cs = CheckStatus(status_val) if status_val in valid_statuses else CheckStatus.NEEDS_REVIEW
            target_result = CheckResult(
                check_id=f"cms.{o.agent_id.lower().replace('-', '_')}",
                review_area=o.review_area,
                sub_category=o.check_group,
                title=o.sub_check,
                status=cs,
                rationale=o.reason,
                checklist_results=[],
            )
            results.append(target_result)
            results_by_agent_id[agent_id_key] = target_result

        # Update or append ChecklistResult
        existing = next((cr for cr in target_result.checklist_results if cr.checklist_id == o.item_number), None)
        if existing:
            existing.status = o.status
            existing.reason = o.reason
            if o.recommendation:
                existing.recommendation = o.recommendation
            if o.supporting_evidence:
                existing.supporting_evidence = list(o.supporting_evidence)
        else:
            target_result.checklist_results.append(
                ChecklistResult(
                    checklist_id=o.item_number,
                    requirement=o.requirement_text,
                    status=o.status,
                    reason=o.reason,
                    recommendation=o.recommendation or "",
                    supporting_evidence=list(o.supporting_evidence or []),
                )
            )

        # Roll up check status so fail or needs_review overrides an optimistic pass
        if o.status.lower() == "fail":
            target_result.status = CheckStatus.FAIL
        elif o.status.lower() == "needs_review" and target_result.status == CheckStatus.PASS:
            target_result.status = CheckStatus.NEEDS_REVIEW


async def _scope_services_to_product(
    review_id: str, services: Services, product_names: list[str]
) -> Services:
    """Restrict RAG retrieval to source docs that mention the promoted product.

    Best-effort: if no product was identified or discovery fails entirely, the
    original (unscoped) services are returned and the agents' product-match
    guardrail remains the safety net.
    """
    if not services.settings.rag_product_scope:
        return services
    if not product_names:
        log.info(
            "Review %s: no product identified; retrieval stays unscoped.",
            review_id,
        )
        return services
    try:
        allowed = await discover_documents(
            services.rag,
            product_names,
            probe_top_k=services.settings.rag_probe_top_k,
        )
    except Exception:  # noqa: BLE001 - scoping must never kill the review
        log.exception(
            "Review %s: product-doc discovery failed; retrieval stays unscoped.",
            review_id,
        )
        return services
    log.info(
        "Review %s: retrieval scoped to product %s",
        review_id, product_names,
    )
    return Services(
        llm=services.llm,
        check_llm=services.check_llm,
        rag=ProductScopedRagClient(services.rag, allowed),
        settings=services.settings,
    )


class CachingRagClient:
    """Coroutine-safe cache wrapper for RAG retrieval during a single review run.

    Guarantees isolation per review/document by being instantiated anew for each review.
    Tracks cache hits/misses for debugging and performance monitoring.
    
    OPTIMIZATION: Added detailed timing metrics for RAG profiling.
    """

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self._cache: dict[tuple, asyncio.Future] = {}
        self._lock = asyncio.Lock()
        self._hits = 0
        self._misses = 0
        # Detailed timing metrics
        self._timing_stats = {
            "cache_lookup_ms": 0.0,
            "semaphore_wait_ms": 0.0,
            "http_request_ms": 0.0,
            "parsing_ms": 0.0,
        }

    async def retrieve(
        self,
        query: str,
        source_doc: SourceDoc,
        *,
        top_k: int | None = None,
    ) -> list[EvidenceChunk]:
        import time
        
        # Time cache lookup
        t_lookup_start = time.perf_counter()
        key = (query, source_doc, top_k)
        async with self._lock:
            if key in self._cache:
                self._hits += 1
                self._timing_stats["cache_lookup_ms"] += (time.perf_counter() - t_lookup_start) * 1000
                log.debug(
                    "RAG cache HIT: source=%s query_hash=%s",
                    source_doc.value,
                    _query_hash(query),
                )
                future = self._cache[key]
            else:
                self._misses += 1
                self._timing_stats["cache_lookup_ms"] += (time.perf_counter() - t_lookup_start) * 1000
                log.debug(
                    "RAG cache MISS: source=%s query_hash=%s query_preview=%s",
                    source_doc.value,
                    _query_hash(query),
                    query[:60] + "..." if len(query) > 60 else query,
                )
                future = asyncio.Future()
                self._cache[key] = future
                asyncio.create_task(self._retrieve_and_set(future, query, source_doc, top_k))
        return await future

    async def _retrieve_and_set(
        self,
        future: asyncio.Future,
        query: str,
        source_doc: SourceDoc,
        top_k: int | None,
    ) -> None:
        import time
        try:
            t_http_start = time.perf_counter()
            res = await self._inner.retrieve(query, source_doc, top_k=top_k)
            self._timing_stats["http_request_ms"] += (time.perf_counter() - t_http_start) * 1000
            future.set_result(res)
        except Exception as e:
            future.set_exception(e)

    async def health(self) -> bool:
        return await self._inner.health()
    
    def get_cache_stats(self) -> dict:
        """Return cache statistics for debugging including detailed timing."""
        total = self._hits + self._misses
        return {
            "hits": self._hits,
            "misses": self._misses,
            "total_queries": total,
            "hit_rate": self._hits / total if total > 0 else 0.0,
            "unique_queries": len(self._cache),
            "timing": self._timing_stats,
        }


def _query_hash(query: str) -> str:
    """Return first 8 chars of query hash for logging."""
    import hashlib
    return hashlib.sha256(query.encode()).hexdigest()[:8]


def _normalize_text(text: str) -> str:
    """Lowercase, strip, remove extra whitespaces and punctuation for comparison."""
    text = " ".join(text.casefold().split())
    text = re.sub(r'[^\w\s]', '', text)
    return text


def _extract_numbers(text: str) -> list[str]:
    """Extract list of digits from text to ensure numbers match exactly."""
    return re.findall(r'\d+', text)


def _is_document_metadata(text: str) -> bool:
    """Check if text appears to be document metadata (footer, header, document ID).
    
    Metadata patterns include:
    - Document IDs (alphanumeric codes like "NVA-US-0042", "DOC-123")
    - Date stamps ("Date of preparation:", year-only dates like "2024", "2025")
    - Page numbers and references
    - Copyright notices
    - Short boilerplate footer text
    
    This helps distinguish metadata (safe to deduplicate across pages) from 
    clinical content (must preserve distinct numbers like dosages).
    """
    normalized = text.strip().lower()
    
    # Short text is likely metadata
    if len(normalized) < 100:
        # Document ID patterns (alphanumeric codes with hyphens/underscores)
        if re.search(r'\b[a-z]{2,5}[-_][a-z]{2,5}[-_]\d{4,}\b', normalized):
            return True
        
        # Date-related patterns
        if re.search(r'\bdate\s+of\s+(preparation|issue|review|approval)', normalized):
            return True
        
        # Year-only dates (2020-2030 range)
        if re.search(r'\b20[2-3]\d\b', normalized):
            # But not if it contains dosage-like patterns
            if not re.search(r'\d+\s*(mg|mcg|ml|g|%|dose|unit)', normalized):
                return True
        
        # Page reference patterns
        if re.search(r'\bpage\s+\d+\b', normalized):
            return True
    
    return False


def _has_clinical_numbers(text: str) -> bool:
    """Check if text contains clinical numbers (dosages, percentages, measurements).
    
    Clinical numbers include:
    - Dosages: "10 mg", "500 mcg", "2 mL"
    - Percentages: "30%", "95% CI"
    - Statistical values: "p<0.05", "HR=1.2"
    - Measurements with units
    
    These numbers must NEVER be merged across different values.
    """
    normalized = text.lower()
    
    # Dosage patterns
    if re.search(r'\d+\.?\d*\s*(mg|mcg|µg|g|ml|l|iu|units?)\b', normalized):
        return True
    
    # Percentage patterns
    if re.search(r'\d+\.?\d*\s*%', normalized):
        return True
    
    # Statistical patterns
    if re.search(r'\bp\s*[<>=]\s*\d', normalized):
        return True
    
    # Measurement with units
    if re.search(r'\d+\.?\d*\s*(mmol|mol|cm|mm|kg|lb|hr|hours?|days?|weeks?|months?)', normalized):
        return True
    
    return False


def is_near_duplicate(t1: str, t2: str, threshold: float = 0.95) -> bool:
    """Check if two texts are near-duplicates with exact number conservation.
    
    Now cross-page aware: metadata-like text is compared regardless of location,
    while clinical content must match numbers exactly.
    """
    n1 = _normalize_text(t1)
    n2 = _normalize_text(t2)
    if n1 == n2:
        return True
    
    # Extract numbers for comparison
    nums1 = _extract_numbers(t1)
    nums2 = _extract_numbers(t2)
    
    # If clinical numbers differ, NOT duplicates
    if _has_clinical_numbers(t1) or _has_clinical_numbers(t2):
        if nums1 != nums2:
            return False
    
    # For metadata, be lenient about minor variations
    if _is_document_metadata(t1) and _is_document_metadata(t2):
        # Still require numbers to match (document IDs, years)
        if nums1 != nums2:
            return False
        # More lenient similarity threshold for metadata
        return SequenceMatcher(None, n1, n2).ratio() >= max(0.85, threshold - 0.1)
    
    # General case: require exact number match
    if nums1 != nums2:
        return False
    
    return SequenceMatcher(None, n1, n2).ratio() >= threshold


def group_duplicates(
    texts: list[str], 
    threshold: float = 0.95,
    text_locations: dict[str, list] | None = None,
) -> tuple[list[str], dict[str, list[str]], dict[str, list]]:
    """Group texts by similarity and return representative texts, original mapping, and locations.

    The representative for each cluster is chosen deterministically: within all
    near-duplicates the lexicographically smallest (normalized) text is preferred
    as representative, so the same input always produces the same cluster heads
    regardless of iteration order. The *original* (un-normalized) text
    corresponding to that minimum is used so that provenance is preserved.
    
    To ensure deterministic clustering regardless of input order, texts are sorted
    by their normalized form before clustering begins.
    
    Returns:
        representatives: List of representative texts (one per cluster)
        mapping: Dict mapping representative -> list of all original texts in cluster
        location_mapping: Dict mapping representative -> list of all locations for texts in cluster
    """
    # Sort texts by normalized form to ensure deterministic cluster formation
    # regardless of input order. This guarantees the same texts always form
    # the same clusters with the same representatives.
    sorted_texts = sorted(texts, key=lambda t: _normalize_text(t))
    
    # Each cluster entry: (representative_original_text, [member_original_texts])
    clusters: list[tuple[str, list[str]]] = []

    for text in sorted_texts:
        placed = False
        for idx, (rep, members) in enumerate(clusters):
            if is_near_duplicate(rep, text, threshold):
                members.append(text)
                # Re-elect representative: smallest normalized text
                norm_rep = _normalize_text(rep)
                norm_candidate = _normalize_text(text)
                if norm_candidate < norm_rep:
                    clusters[idx] = (text, members)
                placed = True
                break
        if not placed:
            clusters.append((text, [text]))

    representatives = [rep for rep, _ in clusters]
    mapping: dict[str, list[str]] = {rep: members for rep, members in clusters}
    
    # Build location mapping: representative -> all locations from all cluster members
    from mlr_backend.agents.context import TextLocation
    location_mapping: dict[str, list[TextLocation]] = {}
    if text_locations:
        for rep, members in mapping.items():
            all_locations: list[TextLocation] = []
            for member in members:
                member_locs = text_locations.get(member, [])
                all_locations.extend(member_locs)
            location_mapping[rep] = all_locations
    
    return representatives, mapping, location_mapping



def replicate_check_result(
    result: CheckResult,
    original_groups: dict[Group, list[str]],
    group_rep_mappings: dict[Group, dict[str, str]],
    threshold: float,
    group_location_mappings: dict[Group, dict[str, list]] | None = None,
) -> None:
    """Copy every verdict judged on a representative text onto its duplicates.

    Agents saw one representative per cluster of near-duplicate texts. Each
    verdict (assessment, flag, finding) is copied - every field intact - onto
    every original text whose representative it matches. A text judged by
    several checklist items keeps all of those verdicts, and a verdict that
    names no extracted text (e.g. "(whole material)") is kept as-is: replication
    never drops a verdict or invents one.
    """
    result.examined = {g.value: list(texts) for g, texts in original_groups.items()}

    originals: dict[str, str] = {}  # original text -> its representative
    for group, orig_texts in original_groups.items():
        rep_map = group_rep_mappings.get(group, {})
        for orig in orig_texts:
            if rep_map.get(orig):
                originals.setdefault(orig, rep_map[orig])

    def _replicate(items: list, text_of: Callable[[Any], str], copy: Callable[[Any, str], Any]) -> list:
        out = []
        for item in items:
            targets = [o for o, rep in originals.items() if is_near_duplicate(text_of(item), rep, threshold)]
            out += [copy(item, o) for o in targets] if targets else [item]
        return out

    result.assessments = _replicate(
        result.assessments, lambda a: a.content,
        lambda a, o: dataclasses.replace(a, content=o, quotes=list(a.quotes), evidence=list(a.evidence)),
    )
    result.flagged_content = _replicate(
        result.flagged_content, lambda f: f.text,
        lambda f, o: FlaggedContent(text=o, issue=f.issue),
    )
    if getattr(result, "findings", None):
        result.findings = _replicate(
            result.findings, lambda f: f.promotional_text,
            lambda f, o: dataclasses.replace(
                f, promotional_text=o, citations=list(f.citations),
                unverified_quotes=list(f.unverified_quotes)),
        )


async def _run_agent(
    agent: CheckAgent,
    ctx: ReviewContext,
    svc: Services,
    sem: asyncio.Semaphore,
    review_id: str,
    precomputed_dedup: dict[Group, dict[str, Any]] | None = None,
) -> CheckResult:
    """Run one agent under the concurrency semaphore with error isolation.

    Any exception is converted into an ``ERROR`` :class:`CheckResult` so one
    failing check never aborts the whole review.
    """
    async with sem:
        before_tokens = snapshot_token_usage()
        try:
            # 1. Filter content and de-duplicate (Requirements 1 & 2)
            target_groups = getattr(agent, "target_groups", set())
            threshold = getattr(svc.settings, "near_duplicate_similarity_threshold", 0.95)

            if precomputed_dedup is not None:
                if target_groups:
                    active_groups = [g for g in ctx._groups if g in target_groups]
                else:
                    active_groups = list(ctx._groups.keys())

                original_groups = {g: precomputed_dedup[g]["original_texts"] for g in active_groups if g in precomputed_dedup}
                filtered_groups = {g: precomputed_dedup[g]["reps"] for g in active_groups if g in precomputed_dedup}
                group_rep_mappings = {g: precomputed_dedup[g]["rep_map"] for g in active_groups if g in precomputed_dedup}
                group_location_mappings = {g: precomputed_dedup[g]["location_mapping"] for g in active_groups if g in precomputed_dedup}
            else:
                if target_groups:
                    original_groups = {g: list(texts) for g, texts in ctx._groups.items() if g in target_groups}
                else:
                    original_groups = {g: list(texts) for g, texts in ctx._groups.items()}

                # De-duplicate per group with location tracking
                filtered_groups = {}
                group_rep_mappings = {}  # Group -> {orig_text: rep_text}
                group_location_mappings = {}  # Group -> {rep_text: [all_locations]}
                
                for group, texts in original_groups.items():
                    reps, mapping, location_mapping = group_duplicates(
                        texts, threshold, ctx._text_locations
                    )
                    filtered_groups[group] = reps

                    # Build mapping for this group
                    group_rep_mappings[group] = {}
                    for rep, originals in mapping.items():
                        for orig in originals:
                            group_rep_mappings[group][orig] = rep
                    
                    # Store location mapping for this group
                    group_location_mappings[group] = location_mapping

            # Log original content hash for determinism debugging
            orig_content_hash = _content_hash(original_groups)
            log.debug(
                "[%s] Original content hash: %s, groups: %s",
                agent.id,
                orig_content_hash,
                sorted(g.value for g in original_groups.keys()),
            )

            # Log deduplication stats and filtered content hash
            orig_count = sum(len(texts) for texts in original_groups.values())
            filtered_count = sum(len(texts) for texts in filtered_groups.values())
            filtered_content_hash = _content_hash(filtered_groups)
            
            if orig_count > filtered_count:
                log.info(
                    "Review %s: Agent %s - deduplicated %d -> %d texts (%.1f%% reduction), filtered_hash=%s",
                    review_id, agent.id, orig_count, filtered_count,
                    100 * (1 - filtered_count / orig_count) if orig_count > 0 else 0,
                    filtered_content_hash,
                )
            else:
                log.debug(
                    "[%s] Filtered content hash: %s (no deduplication)",
                    agent.id,
                    filtered_content_hash,
                )

            filtered_ctx = ReviewContext(
                material_type=ctx.material_type,
                document_name=ctx.document_name,
                groups=filtered_groups,
                style_facts=ctx.style_facts,
                text_locations=ctx._text_locations,
            )

            # 2. Run agent check on filtered context
            with capture_timing("agent_check", review=review_id, check=agent.id) as t:
                result = await agent.run(filtered_ctx, svc)
            result.duration_ms = t.elapsed_ms
            result.check_token_usage = diff_token_usage(before_tokens)

            # 3. Replicate results back to original duplicate/near-duplicate texts (Requirement 4)
            # Preserve all page/bbox locations from all occurrences
            if result.status != CheckStatus.ERROR and original_groups:
                replicate_check_result(
                    result, original_groups, group_rep_mappings, 
                    threshold, group_location_mappings
                )


            return result
        except Exception:  # noqa: BLE001 - isolate any agent failure
            # Log the technical detail; the rationale shown to users stays generic.
            log.exception("[%s] check raised; recording ERROR result.", agent.id)
            return CheckResult(
                check_id=agent.id,
                review_area=agent.review_area,
                sub_category=agent.sub_category,
                title=agent.title,
                status=CheckStatus.ERROR,
                rationale="This check could not be completed due to a system error "
                "and needs manual review.",
            )


def _content_hash(groups: dict) -> str:
    """Compute deterministic hash of content groups for debugging."""
    import hashlib
    # Sort groups by key, then sort texts within each group
    content_str = ""
    for group in sorted(groups.keys(), key=lambda g: g.value if hasattr(g, 'value') else str(g)):
        texts = groups[group]
        content_str += f"{group.value if hasattr(group, 'value') else str(group)}:"
        content_str += "|".join(sorted(texts))
        content_str += ";"
    return hashlib.sha256(content_str.encode()).hexdigest()[:12]
