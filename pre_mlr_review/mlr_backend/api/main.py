"""FastAPI application factory and lifespan wiring.

Run with: ``uvicorn mlr_backend.api.main:app``
"""

from __future__ import annotations

import logging
import sys
from contextlib import asynccontextmanager
from pathlib import Path

# Allow running this file directly: `python mlr_backend/api/main.py`.
if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

logger = logging.getLogger(__name__)

from mlr_backend.agents.registry import get_agents, load_all_agents
from mlr_backend.agents.services import Services
from mlr_backend.api.routes import router
from mlr_backend.core.cms_mapping import load_cms_mapping
from mlr_backend.core.config import get_settings
from mlr_backend.core.logging_config import setup_logging
from mlr_backend.core.job_store import SqliteJobStore
from mlr_backend.llm.client import build_llm_client
from mlr_backend.rag.client import RagClient


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup: build settings, store, LLM + RAG clients, load agents.

    Everything is placed on ``app.state`` for the route dependencies to read.
    """
    settings = get_settings()
    setup_logging(settings.log_level, settings.log_file)
    logger.info("Starting MLR Review backend (log_level=%s)", settings.log_level)

    # Postgres when DATABASE_URL is set (job state + mandatory immutable audit
    # log); otherwise SQLite + an in-memory audit double for local/dev/tests.
    pg_pool = None
    if settings.database_url:
        from mlr_backend.audit.store import PostgresAuditStore
        from mlr_backend.core.pg import make_pool
        from mlr_backend.core.pg_job_store import PostgresJobStore

        pg_pool = make_pool(settings.database_url)
        store = PostgresJobStore(pg_pool)
        audit = PostgresAuditStore(pg_pool)
        if settings.db_auto_init:
            # Skip in production: the schema is provisioned via db/schema.sql and
            # the app role does not own audit_log (so it cannot run DDL on it).
            store.init_db()
            audit.init_db()
        logger.info("Postgres job store + immutable audit log ready")
    else:
        from mlr_backend.audit.store import InMemoryAuditStore

        store = SqliteJobStore(settings.db_path)
        audit = InMemoryAuditStore()
        if settings.db_auto_init:
            store.init_db()
        logger.info("SQLite job store ready at %s (audit: in-memory)", settings.db_path)

    rag = RagClient(
        settings.rag_base_url,
        settings.rag_default_collection,
        settings.rag_top_k,
        collections=settings.rag_collections(),
        auth_user=settings.rag_auth_user,
        auth_password=settings.rag_auth_password,
        repository_id=settings.rag_repository_id,
        timeout=settings.rag_timeout,
        max_retries=settings.rag_max_retries,
        retry_wait_seconds=settings.request_retry_wait_seconds,
        retry_backoff=settings.request_retry_backoff,
        retry_max_wait=settings.request_retry_max_wait,
        max_concurrent=settings.max_concurrent_retrievals,
    )
    logger.info(
        "RAG client targeting %s (timeout=%.1fs, max_retries=%d)",
        settings.rag_base_url,
        settings.rag_timeout,
        settings.rag_max_retries,
    )

    # Degrade gracefully: the server still boots if the LLM client or the agent
    # registry aren't ready yet (e.g. those modules are still being built).
    try:
        llm = build_llm_client(settings)
    except Exception as exc:  # noqa: BLE001 - boot without LLM rather than crash
        logger.warning("LLM client unavailable, continuing without it: %s", exc)
        llm = None

    # Cheaper model for per-sentence checks; falls back to the default model.
    check_llm = llm
    if llm is not None and settings.check_model:
        try:
            check_llm = build_llm_client(settings, model=settings.check_model)
        except Exception as exc:  # noqa: BLE001 - fall back to the default model
            logger.warning("Check LLM unavailable, using default model: %s", exc)

    app.state.store = store
    app.state.audit = audit
    app.state.services = Services(
        llm=llm, check_llm=check_llm, rag=rag, settings=settings
    )

    try:
        app.state.cms_mapping = load_cms_mapping()
    except Exception as exc:  # noqa: BLE001
        logger.warning("CMS mapping unavailable: %s", exc)
        app.state.cms_mapping = None

    try:
        load_all_agents()
        logger.info(
            "Loaded %d check agent(s); LLM %s",
            len(get_agents()),
            "ready" if llm is not None else "UNAVAILABLE",
        )
    except Exception as exc:  # noqa: BLE001 - boot with no agents registered
        logger.warning("Agent registry unavailable: %s", exc)

    logger.info("Startup complete.")
    yield
    logger.info("Shutting down MLR Review backend.")
    if pg_pool is not None:
        pg_pool.close()


def create_app() -> FastAPI:
    """Construct the FastAPI app, attach lifespan, and include the router."""
    app = FastAPI(title="MLR Review Backend", lifespan=lifespan)

    # Exposed as an open public API: allow cross-origin calls from any client.
    origins = get_settings().cors_origins()
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=origins != ["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    app.include_router(router)
    return app


app = create_app()
