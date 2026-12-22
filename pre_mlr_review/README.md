# MLR Review System

AI-assisted **Medical / Legal / Regulatory (MLR)** review of pharmaceutical
promotional content. A promotional document (PDF, or a Veeva Vault document) is
extracted, its content classified into groups and claims, and a set of
LLM-driven **check agents** run concurrently — each validating its content
against source documents retrieved from a **RAG** service — producing a
structured JSON report with verified, sourced evidence.

> **Domain-deep, not surface-text.** The system does not check grammar, spelling,
> or style. It extracts the *claim a reader takes away* (explicit and implied,
> including net impression) and validates its substance — population, endpoint,
> magnitude, statistical significance, indication, dose — against source
> evidence.


## Components

The system has two deployable parts plus an external RAG service:

| Component | What it is | Detailed docs |
|-----------|-----------|---------------|
| **Backend** | FastAPI service: ingestion → classification → concurrent grounded check agents → report, with an immutable Postgres audit trail. | [`mlr_backend/README.md`](mlr_backend/README.md) |
| **Veeva Custom Page** | In-Vault UI (Web SDK React) + a Java `PageController` that pulls the document, drives the review, and renders results / annotations inside Vault. | [`custom-page/README.md`](custom-page/README.md) |
| **RAG service** (external) | `rag-builder` retrieve-only API over Weaviate; embeds and serves source-document chunks. Maintained/deployed separately, not from this repo. | — |

## End-to-end flow

```
Reviewer in Veeva ──(VPK custom page)──> runMlrReview
        │
        ▼  Java PageController resolves the user (triggered_by) + document
  POST /reviews/veeva ─────────────────> Backend
        │
        ├─ pull document from Vault (retry + exponential backoff)
        ├─ extract blocks (pdfplumber)
        ├─ classify into groups + claims (LLM or SetFit)
        ├─ product-scope the RAG retrieval
        ├─ fan out check agents concurrently:
        │     pick groups → RAG retrieve evidence → LLM verdict
        │                 → verify quotes verbatim against retrieved chunks
        ├─ assemble JSON report (models, token usage, step timings)
        └─ write immutable audit records (Postgres, hash-chained)
        │
        ▼  page polls
  GET /reviews/{id}          → status / progress
  GET /reviews/{id}/report   → full report  ──> rendered in Vault
```

## Repository layout

| Path | Role |
|------|------|
| `mlr_backend/` | The FastAPI backend (see its README) |
| `custom-page/` | Veeva Vault custom page: Web SDK + Java + VPK build (see its README) |
| `config/settings.yaml` | Non-secret runtime config (version controlled) |
| `prompts/` | Externalised, version-controlled LLM prompts |
| `db/` | Postgres `schema.sql` + `audit_grants.sql` |
| `doc/` | Operator / reference docs (audit trail, model rationale, etc.) |
| `tests/` | Offline, deterministic test suite |
| `rag-builder/` | External RAG service (vendored; not deployed from here) |

## Quick start (backend, local)

```bash
python -m venv .venv && source .venv/Scripts/activate
pip install -r requirements.txt
cp .env.example .env        # set OPENAI/Azure keys, RAG_BASE_URL, etc.
uvicorn mlr_backend.api.main:app --reload --port 8090
pytest -q                   # offline, deterministic
```

Local dev uses SQLite + an in-memory audit double. Set `DATABASE_URL` to switch
to Postgres (job state + the mandatory immutable audit log). See
[`doc/audit-trail.md`](doc/audit-trail.md).

## Configuration precedence

`OS environment > .env > config/settings.yaml`. Secrets (API keys, `DATABASE_URL`,
Vault credentials) live in `.env` only and are never committed. Non-secret tuning
(models, retries, RAG top-k) lives in `config/settings.yaml`.

## Architecture diagrams

Place rendered diagrams in `public/` (create it at the repo root):

- `public/architecture.png` — whole-system view (this README)
- `public/backend-architecture.png` — backend internals (`mlr_backend/README.md`)
- `public/custom-page-architecture.png` — Vault page + VPK (`custom-page/README.md`)

## Further reading

- Backend internals & extension guide → [`mlr_backend/README.md`](mlr_backend/README.md)
- Veeva custom page & VPK packaging → [`custom-page/README.md`](custom-page/README.md)
- Model choices & rationale → [`doc/model-rationale.md`](doc/model-rationale.md)
- Immutable audit trail → [`doc/audit-trail.md`](doc/audit-trail.md)
- Contributor standards → [`CLAUDE.md`](CLAUDE.md)
