"""FastAPI route handlers (thin: delegate to store / worker / registry)."""

from __future__ import annotations

import json
import logging
import re
import shutil
from pathlib import Path
from typing import IO, Annotated
from uuid import uuid4

import anyio
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile

from mlr_backend.agents.registry import get_agents
from mlr_backend.agents.services import Services
from mlr_backend.audit.store import AuditStore
from mlr_backend.core.cms_context import validate_cms_context_payload
from mlr_backend.api.schemas import (
    BlocksReviewRequest,
    CheckInfo,
    HealthResponse,
    ReviewCreatedResponse,
    ReviewStatusResponse,
    ReviewSummary,
)
from mlr_backend.classification.service_client import classifier_service_health
from mlr_backend.core.enums import JobStatus, MaterialType, ReviewScope
from mlr_backend.core.job_store import JobStore
from mlr_backend.core.timing import log_timing
from mlr_backend.ingestion.pdf_extractor import ContentBlock
from mlr_backend.worker import enqueue_review

log = logging.getLogger(__name__)
router = APIRouter()


def _upload_destination(upload_dir: Path, review_id: str) -> Path:
    """Path for an uploaded PDF, built only from the server-generated review_id.

    ``review_id`` is a uuid4 hex (no path separators), never user input. We still
    resolve and confirm the result stays inside ``upload_dir`` so no value can
    escape it via traversal.
    """
    dest = (upload_dir / f"{review_id}.pdf").resolve()
    if dest.parent != upload_dir.resolve():
        raise HTTPException(status_code=400, detail="invalid upload path")
    return dest


def _for_log(value: str) -> str:
    """Strip CR/LF/control chars so user-supplied text can't forge log lines."""
    return re.sub(r"[\x00-\x1f\x7f]", " ", value)[:200]


def _write_stream(src: IO[bytes], dest: Path) -> None:
    """Stream an open file object to ``dest`` (blocking; run off the loop)."""
    with dest.open("wb") as buffer:
        shutil.copyfileobj(src, buffer)


def get_store(request: Request) -> JobStore:
    """Dependency: the shared :class:`JobStore` from app state."""
    return request.app.state.store


def get_services(request: Request) -> Services:
    """Dependency: the shared :class:`Services` from app state."""
    return request.app.state.services


def get_audit(request: Request) -> AuditStore:
    """Dependency: the shared :class:`AuditStore` from app state."""
    return request.app.state.audit


# Type aliases for the injected dependencies (FastAPI ``Annotated`` style).
StoreDep = Annotated[JobStore, Depends(get_store)]
ServicesDep = Annotated[Services, Depends(get_services)]
AuditDep = Annotated[AuditStore, Depends(get_audit)]


@router.post(
    "/reviews",
    responses={400: {"description": "The upload could not be stored."}},
)
async def create_review(
    material_type: Annotated[MaterialType, Form()],
    file: Annotated[UploadFile, File()],
    store: StoreDep,
    services: ServicesDep,
    audit: AuditDep,
    scope: Annotated[ReviewScope, Form()] = ReviewScope.ALL,
    triggered_by_id: Annotated[str, Form()] = "",
    triggered_by_name: Annotated[str, Form()] = "",
    cms_context: Annotated[str, Form()] = "",
    brand_context: Annotated[str, Form()] = "",
) -> ReviewCreatedResponse:
    """Save the PDF, create a QUEUED job, enqueue it, return the review id."""
    review_id = uuid4().hex
    upload_dir = Path(services.settings.upload_dir)
    upload_dir.mkdir(parents=True, exist_ok=True)
    dest = _upload_destination(upload_dir, review_id)
    await anyio.to_thread.run_sync(_write_stream, file.file, dest)

    document_name = file.filename or dest.name
    store.create_job(review_id, material_type, document_name)
    log.info(
        "Created review %s for %r (scope=%s)",
        review_id, _for_log(document_name), scope.value,
    )
    triggered_by = (
        {"id": triggered_by_id, "name": triggered_by_name}
        if (triggered_by_id or triggered_by_name)
        else None
    )

    # Ingest and validate CMS context if provided
    parsed_cms_context: dict | None = None
    raw_ctx_str = cms_context or brand_context
    if raw_ctx_str:
        if isinstance(raw_ctx_str, str):
            try:
                parsed_cms_context = json.loads(raw_ctx_str)
            except Exception as e:
                raise HTTPException(status_code=400, detail=f"Invalid JSON in context payload: {e}")
        elif isinstance(raw_ctx_str, dict):
            parsed_cms_context = raw_ctx_str

    if parsed_cms_context:
        # Schema validation: if it contains provider_statuses or document, validate against cms_context.schema.json
        if "provider_statuses" in parsed_cms_context or "document" in parsed_cms_context:
            is_valid, validation_err = validate_cms_context_payload(parsed_cms_context)
            if not is_valid:
                log.warning("cms_context failed schema validation: %s", validation_err)
                raise HTTPException(
                    status_code=422,
                    detail=f"cms_context schema validation error: {validation_err}",
                )

    enqueue_review(
        review_id, str(dest), material_type, store, services, audit,
        scope=scope, triggered_by=triggered_by, cms_context=parsed_cms_context,
    )

    return ReviewCreatedResponse(review_id=review_id, status=JobStatus.QUEUED.value)


@router.post(
    "/reviews/blocks",
    responses={422: {"description": "No non-empty blocks were submitted."}},
)
async def create_review_from_blocks(
    body: BlocksReviewRequest,
    store: StoreDep,
    services: ServicesDep,
    audit: AuditDep,
) -> ReviewCreatedResponse:
    """Review pre-extracted content blocks (video/image/media extraction).

    The extraction already happened in the submitting service; this skips the
    PDF extraction step and runs classification + checks on the given blocks.
    """
    blocks = [
        ContentBlock(
            id=f"b{index}",
            text=" ".join(block.text.split()),
            page=block.page,
            element_type=block.element_type,
        )
        for index, block in enumerate(
            block for block in body.blocks if block.text.strip()
        )
    ]
    if not blocks:
        raise HTTPException(status_code=422, detail="blocks must contain non-empty text")

    review_id = uuid4().hex
    store.create_job(review_id, body.material_type, body.document_name)
    log.info(
        "Created blocks review %s for %r (%d block(s), scope=%s)",
        review_id, _for_log(body.document_name), len(blocks), body.scope.value,
    )

    parsed_cms_context: dict | None = None
    raw_ctx = body.cms_context or body.brand_context
    if raw_ctx:
        if isinstance(raw_ctx, str):
            try:
                parsed_cms_context = json.loads(raw_ctx)
            except Exception as e:
                raise HTTPException(status_code=400, detail=f"Invalid JSON in context payload: {e}")
        elif isinstance(raw_ctx, dict):
            parsed_cms_context = raw_ctx

    if parsed_cms_context:
        if "provider_statuses" in parsed_cms_context or "document" in parsed_cms_context:
            is_valid, validation_err = validate_cms_context_payload(parsed_cms_context)
            if not is_valid:
                log.warning("cms_context failed schema validation: %s", validation_err)
                raise HTTPException(
                    status_code=422,
                    detail=f"cms_context schema validation error: {validation_err}",
                )

    enqueue_review(
        review_id, "", body.material_type, store, services, audit,
        scope=body.scope,
        triggered_by=body.triggered_by.model_dump() if body.triggered_by else None,
        blocks=blocks,
        document_name=body.document_name,
        style_facts=body.style_facts,
        cms_context=parsed_cms_context,
    )
    return ReviewCreatedResponse(review_id=review_id, status=JobStatus.QUEUED.value)




@router.get("/reviews")
async def list_reviews(store: StoreDep) -> list[ReviewSummary]:
    """List past reviews, newest first."""
    return [
        ReviewSummary(
            review_id=j.review_id,
            material_type=j.material_type,
            document_name=j.document_name,
            status=j.status,
            created_at=j.created_at,
        )
        for j in store.list_jobs()
    ]


@router.get(
    "/reviews/{review_id}",
    responses={404: {"description": "No review with this id exists."}},
)
async def get_review(review_id: str, store: StoreDep) -> ReviewStatusResponse:
    """Return job status and progress for polling."""
    job = store.get_job(review_id)
    if job is None:
        raise HTTPException(status_code=404, detail="review not found")
    return ReviewStatusResponse(
        review_id=job.review_id,
        status=job.status,
        progress_done=job.progress_done,
        progress_total=job.progress_total,
        error=job.error,
    )


@router.get(
    "/reviews/{review_id}/report",
    responses={
        404: {"description": "No review with this id exists."},
        409: {"description": "The review has not completed yet."},
    },
)
async def get_report(review_id: str, store: StoreDep) -> dict:
    """Return the full report (404 if unknown, 409 if not yet completed)."""
    job = store.get_job(review_id)
    if job is None:
        raise HTTPException(status_code=404, detail="review not found")
    if job.report is None:
        raise HTTPException(status_code=409, detail="review not completed")
    return job.report


@router.get(
    "/reviews/{review_id}/classification-audit",
    responses={
        404: {"description": "No review with this id exists."},
        409: {"description": "The review has not completed yet."},
    },
)
async def get_classification_audit(review_id: str, store: StoreDep) -> dict:
    """Return classification and agent-routing audit JSON for a review."""
    job = store.get_job(review_id)
    if job is None:
        raise HTTPException(status_code=404, detail="review not found")
    if job.report is None:
        raise HTTPException(status_code=409, detail="review not completed")

    from mlr_backend.agents.registry import get_agents, get_relevant_agents
    from mlr_backend.classification.classifier import _parse_group_value
    from mlr_backend.core.enums import MaterialType

    summary = job.report.get("summary", {})
    detected_groups = summary.get("detected_groups", [])

    all_agents = get_agents()
    parsed_groups = {g for g in (_parse_group_value(k) for k in detected_groups) if g is not None}
    mat_type = MaterialType.DETAIL_AID
    try:
        mat_type = MaterialType(job.material_type)
    except ValueError:
        pass

    selected_agents = get_relevant_agents(parsed_groups, mat_type)

    routing_table = {}
    for agent in selected_agents:
        tg = getattr(agent, "target_groups", set())
        matched = [g.value for g in tg if g in parsed_groups]
        routing_table[agent.id] = {
            "selected": True,
            "always_run": getattr(agent, "always_run", False),
            "target_groups": [g.value for g in tg],
            "matched_trigger_groups": matched,
            "reason": (
                "always_run=True"
                if getattr(agent, "always_run", False)
                else "detected group matched agent target_groups"
            ),
        }

    return {
        "review_id": review_id,
        "document_name": job.document_name,
        "material_type": job.material_type,
        "classification": {
            "detected_groups": list(detected_groups),
            "total_groups": len(detected_groups),
        },
        "agent_routing": {
            "total_registered_agents": len(all_agents),
            "selected_agents_count": len(selected_agents),
            "routing_details": routing_table,
        },
    }


@router.get("/checks")
async def list_checks() -> list[CheckInfo]:
    """List all registered check agents (introspection)."""
    return [
        CheckInfo(
            id=agent.id,
            review_area=agent.review_area,
            sub_category=agent.sub_category,
            title=agent.title,
            applicable_material_types=sorted(
                agent.applicable_material_types, key=lambda m: m.value
            ),
            target_groups=sorted(g.value for g in agent.target_groups),
            source_doc_types=sorted(s.value for s in agent.source_doc_types),
        )
        for agent in get_agents()
    ]


@router.get("/health")
async def health(services: ServicesDep) -> HealthResponse:
    """Report backend, RAG, LLM, and classifier reachability/configuration."""
    rag_ok = await services.rag.health()
    llm_ok = services.llm is not None

    settings = services.settings
    if (settings.classifier_backend or "llm").lower() == "service":
        classifier = f"service:{settings.classifier_engine}"
        classifier_ok = await classifier_service_health(settings)
    else:
        classifier = "llm"
        classifier_ok = True

    return HealthResponse(
        status="ok" if (rag_ok and llm_ok and classifier_ok) else "degraded",
        rag_ok=rag_ok,
        llm_ok=llm_ok,
        classifier=classifier,
        classifier_ok=classifier_ok,
    )
