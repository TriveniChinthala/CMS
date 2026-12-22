"""Bridge from the API request to the async review pipeline."""

from __future__ import annotations

import asyncio
import logging

from mlr_backend.agents.services import Services
from mlr_backend.audit.store import AuditStore
from mlr_backend.core.enums import MaterialType, ReviewScope
from mlr_backend.core.job_store import JobStore
from mlr_backend.pipeline import run_review

log = logging.getLogger(__name__)

# Keep strong references to in-flight tasks so they are not garbage-collected
# before they finish (asyncio only holds a weak reference to running tasks).
_BACKGROUND_TASKS: set[asyncio.Task] = set()


def enqueue_review(
    review_id: str,
    pdf_path: str,
    material_type: MaterialType,
    store: JobStore,
    services: Services,
    audit: AuditStore,
    scope: ReviewScope = ReviewScope.ALL,
    triggered_by: dict | None = None,
    blocks: list | None = None,
    document_name: str | None = None,
    style_facts: list[str] | None = None,
    cms_context: dict | None = None,
) -> None:
    """Schedule the review to run in the background (``asyncio.create_task``).

    Returns immediately; the work runs on the event loop and reports progress
    and the final report back through ``store`` (and the audit log via ``audit``).
    """
    task = asyncio.create_task(
        _process(
            review_id, pdf_path, material_type, store, services, audit,
            scope, triggered_by, blocks, document_name, style_facts,
            cms_context,
        )
    )
    _BACKGROUND_TASKS.add(task)
    task.add_done_callback(_BACKGROUND_TASKS.discard)
    log.info("Enqueued review %s (%d task(s) in flight)", review_id, len(_BACKGROUND_TASKS))


async def _process(
    review_id: str,
    pdf_path: str,
    material_type: MaterialType,
    store: JobStore,
    services: Services,
    audit: AuditStore,
    scope: ReviewScope = ReviewScope.ALL,
    triggered_by: dict | None = None,
    blocks: list | None = None,
    document_name: str | None = None,
    style_facts: list[str] | None = None,
    cms_context: dict | None = None,
) -> None:
    """Delegate to ``pipeline.run_review`` (which manages status transitions)."""
    kwargs = {}
    if cms_context is not None:
        kwargs["cms_context"] = cms_context
    await run_review(
        review_id, pdf_path, material_type, store, services, audit,
        scope=scope, triggered_by=triggered_by,
        blocks=blocks, document_name=document_name, style_facts=style_facts,
        **kwargs,
    )
