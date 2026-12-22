# MLR Review Backend — Technical Reference

FastAPI service that runs AI-assisted Medical / Legal / Regulatory review of
pharmaceutical promotional content. This document is the deep technical reference;
for the system overview see the [root README](../README.md).

![Backend Architecture](../public/backend-architecture.png)

---


## 1. Pipeline overview

```
POST /reviews (PDF + material_type)   or   POST /reviews/veeva (doc_id)
  │
  ├─ (veeva) pull document from Vault          [veeva/client.py]   ┐ retry +
  ├─ save upload (streamed, off event loop)     [api/routes.py]     │ backoff
  ├─ extract blocks                             [ingestion/]        │
  ├─ classify → groups + claims + product       [classification/]  ┘
  ├─ build ReviewContext
  ├─ product-scope the RAG client               [rag/scope.py]
  ├─ fan out check agents (Semaphore-bounded)   [agents/]
  │     each: pick groups → RAG retrieve → LLM verdict
  │           → verify quotes verbatim → provenance
  ├─ assemble report                            [reporting/report.py]
  ├─ audit "review_completed"  (mandatory)      [audit/]
  └─ save report                                [core/*_job_store.py]

GET /reviews/{id}          → status / progress
GET /reviews/{id}/report   → full report
```

Orchestration lives in [`pipeline.py`](pipeline.py); the HTTP→background bridge in
[`worker.py`](worker.py). One review never blocks another — work runs as a
background task; a failing check yields an `ERROR` result rather than aborting.

---

## 2. Architecture rules

- **Single responsibility per module.** A file does one thing; split it if it
  grows past ~200 lines or mixes concerns.
- **Depend on interfaces, not implementations.** Agents receive a `Services`
  bundle (`llm`, `check_llm`, `rag`, `settings`) by injection — they never import
  a concrete client or read env directly.
- **Layer boundaries (no upward/cyclic imports):**
  `core` → (nothing) · `ingestion`/`llm`/`rag` → `core` ·
  `classification` → `ingestion`,`llm`,`core` ·
  `agents` → `classification`,`llm`,`rag`,`core` ·
  `reporting`/`pipeline`/`worker` → `agents`,… · `api` → everything.
- **Thin routes.** `api/routes.py` validates input and delegates; no business
  logic there.
- **Errors are values in the check path.** A failing agent → `CheckResult(ERROR)`;
  RAG/LLM unavailability → `NEEDS_REVIEW`. Job-level failure → `JobStatus.FAILED`.
- **Never leak technical detail to the user.** API responses, `JobStatus.FAILED`
  errors, and check `rationale` carry a generic message; the real exception /
  stack / raw model output is logged server-side with `log.exception(...)`.

---

## 3. Package map

| Package | Responsibility |
|---------|----------------|
| `api/` | FastAPI app (`main.py`), routes (`routes.py`), Pydantic I/O (`schemas.py`) |
| `core/` | `config.py` (Settings), `enums.py`, job stores (SQLite + Postgres), `retry.py`, `timing.py`, `prompts.py`, `logging_config.py` |
| `ingestion/` | PDF → content blocks (`pdf_extractor.py`, pdfplumber fallback) |
| `classification/` | group taxonomy, LLM classifier, SetFit service client, sanitizer, product-name extraction |
| `agents/` | `base.py` (`CheckAgent` / `GroundedCheckAgent` / `CheckResult`), `registry.py` (auto-discovery), `services.py`, `context.py`, `provenance.py`, and one file per check under `medical/`, `legal/`, `regulatory/` |
| `llm/` | provider-agnostic LLM client (OpenAI / Azure OpenAI), token metering |
| `rag/` | retrieve-only HTTP client for rag-builder; product-scoping (`scope.py`) |
| `reporting/` | report assembly (`report.py`) |
| `audit/` | immutable audit store (`store.py`), hash chain (`hashchain.py`) |
| `veeva/` | async Vault client (auth + document download) |
| `pipeline.py` | the orchestrator |
| `worker.py` | background-task bridge (`enqueue_review`) |

---

## 4. Check agents

The core abstraction. Every check is a subclass of `GroundedCheckAgent` (in
[`agents/base.py`](agents/base.py)) that is mostly declarative metadata plus
optional prompt overrides.

### Shared grounded flow (`GroundedCheckAgent`)

1. **Gather** the verbatim texts for the check's `target_groups` from the
   `ReviewContext`. No content → `NEEDS_REVIEW`.
2. **Retrieve** evidence: build a RAG query from the texts (`_build_retrieval_query`)
   and query each `source_doc_type`. No evidence → `NEEDS_REVIEW`.
3. **Verdict**: call the LLM (`check_llm` if set, else `llm`) in JSON mode with the
   check's `_build_verdict_prompt` + the product-match verification addendum.
4. **Verify provenance**: a verdict's cited quotes only acquire document / page /
   section / score when they **literally appear** in a retrieved chunk —
   provenance is copied from the chunk, never trusted from the model. A `PASS`
   whose quotes all fail verification is **downgraded** to `NEEDS_REVIEW`.
5. **Source-match guardrail**: if the model reports the evidence is for a
   different product/molecule, the check is forced to `FAIL` (never PASS an
   unverifiable claim).

### Result statuses (`CheckStatus`)

`PASS` · `FAIL` · `NEEDS_REVIEW` (no content / no evidence / unparseable / unaudited
PASS) · `ERROR` (the check raised). `retrieval_confidence` is the best verified
evidence score; `confidence` is the model's reasoning confidence — reported
separately for auditability.

### Adding a new check (the only extension pattern)

1. New file under `agents/<area>/<check>.py`.
2. Subclass `GroundedCheckAgent`; set metadata: `id`, `review_area`,
   `sub_category`, `title`, `applicable_material_types`, `target_groups`,
   `source_doc_types`; decorate with `@register_agent`.
3. Optionally override `_build_retrieval_query` / `_build_verdict_prompt` for
   check-specific domain reasoning. Query the RAG on the claims, not raw text.
4. No other file changes — `load_all_agents()` discovers it.

`ReviewScope` (medical / legal / regulatory / all) restricts which agents run; it
is threaded from the request through `get_agents_for(material_type, scope)`.

---

## 5. Configuration (`core/config.py`)

Pydantic-settings. Precedence: **OS env > `.env` > `config/settings.yaml`**.
Secrets (API keys, `DATABASE_URL`, Vault creds) live in `.env` only.

Key groups:

- **Models** — `llm_model` (classification) and `check_model` (per-sentence
  verdicts; empty reuses `llm_model`), plus `llm_max_retries`. See
  [`doc/model-rationale.md`](../doc/model-rationale.md) for the current pairing
  and the reasoning behind it.
- **HTTP retries** (RAG / classifier / Veeva) — `request_max_retries`,
  `request_retry_wait_seconds`, `request_retry_backoff` (1.0 = fixed, 2.0 =
  exponential), `request_retry_max_wait`.
- **Classification** — `classifier_backend` (`llm` | `service`),
  `classifier_engine` (`llm` | `setfit`), `classification_seed`.
- **RAG** — `rag_base_url`, `rag_top_k`, collections, `rag_product_scope`.
- **Storage** — `db_path` (SQLite), `database_url` (Postgres), `db_auto_init`
  (set **false** in production where the schema is provisioned externally).
- **API** — `cors_origins`, `log_level`, `log_file`.

---

## 6. Persistence & audit

### Job store
`JobStore` is a Protocol with two implementations: `SqliteJobStore` (default,
dev) and `PostgresJobStore` (when `DATABASE_URL` is set). Holds live job state and
the final report.

### Immutable audit trail (`audit/`)
When `DATABASE_URL` is set, every review writes `review_created` →
`review_completed` (and `review_failed` on error) to an **append-only,
hash-chained** `audit_log`. The `review_completed` write is **mandatory and
happens before `save_report`**, so no COMPLETED state is ever persisted without
its audit record. Three immutability layers: hash chain (tamper-evident) + DB
grants (`REVOKE UPDATE/DELETE/TRUNCATE`) + the app role not owning the table.
Full operator guide: [`doc/audit-trail.md`](../doc/audit-trail.md). Schema +
grants: [`db/schema.sql`](../db/schema.sql), [`db/audit_grants.sql`](../db/audit_grants.sql).

`triggered_by` (Veeva user id + display name) is resolved **server-side** in the
custom page's Java controller and recorded in the audit payload — not supplied by
the browser.

---

## 7. External integrations

- **LLM** ([`llm/client.py`](llm/client.py)) — OpenAI or Azure OpenAI, selected by
  env. Retries are the SDK's (exponential backoff + jitter). Per-review token
  usage is metered via a ContextVar and stamped into the report.
- **RAG** ([`rag/client.py`](rag/client.py)) — retrieve-only over `POST /v1/retrieve`.
  Product-scoping (`rag/scope.py`) discovers which source docs mention the
  promoted product and restricts retrieval to them; the agents' product-match
  guardrail is the safety net if scoping is off or fails.
- **Veeva** ([`veeva/client.py`](veeva/client.py)) — async auth + document
  download (source file, then viewable rendition). Wrapped in the shared
  retry/backoff policy.

---

## 8. Observability

- **Logging** — every module uses `logging.getLogger(__name__)`; configured by
  `core/logging_config.py` (the `mlr_backend` tree, console + optional file).
- **Performance timing** — `core/timing.py` `log_timing()` emits
  `perf step=<name> elapsed_ms=<n> …` on the `mlr_backend.perf` logger for the
  Veeva pull, extraction, classification, per-source RAG retrieval, and each
  agent check. Filter with `grep "step="`.

---

## 9. API surface (`api/routes.py`)

| Method & path | Purpose |
|---|---|
| `POST /reviews` | Upload a PDF, enqueue a review |
| `POST /reviews/veeva` | Pull a Vault document by id, enqueue a review |
| `GET /reviews` | List past reviews (newest first) |
| `GET /reviews/{id}` | Status / progress (for polling) |
| `GET /reviews/{id}/report` | Full report (409 until completed) |
| `GET /checks` | List registered check agents (introspection) |
| `GET /health` | Backend / RAG / LLM / classifier reachability |

---

## 10. Run, test, deploy

```bash
# local
pip install -r requirements.txt
cp .env.example .env
uvicorn mlr_backend.api.main:app --reload --port 8090

# tests — offline & deterministic (FakeLLMClient / FakeRagClient)
pytest -q
# Postgres-backed tests run only when TEST_DATABASE_URL is set
TEST_DATABASE_URL=postgresql://… pytest -q tests/test_pg_stores.py

# container
docker compose up        # backend + postgres
```

Production checklist: set `DATABASE_URL` (provision schema via `db/*.sql` first),
set `DB_AUTO_INIT=false`, install `psycopg`/`psycopg_pool`, point `RAG_BASE_URL`
at the running rag-builder API, and configure LLM credentials.

## Coding standards

Python 3.10+, `from __future__ import annotations`, full type hints (`X | None`),
docstrings on public APIs, Black (88) + isort + Ruff. See [`CLAUDE.md`](../CLAUDE.md).
