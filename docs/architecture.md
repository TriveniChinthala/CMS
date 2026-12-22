# Architecture

**CMS owns the business. Agent Studio owns the processing. REST APIs connect them.**

## Ownership
| Belongs in CMS | Belongs in Agent Studio |
|---|---|
| Document upload and management | PDF extraction, normalization |
| PI section records, editing | PI section extraction |
| Claim Library, claim approval | Claim identification, claim-to-evidence mapping |
| Users, permissions, approvals, business audit | Tools, prompts, LLM providers, workflows |
| Calls the Agent API | Job execution and execution history |

Agent results are drafts. They never count as approved content. CMS imports them idempotently after its own review.

## Rules
1. Never import CMS code or read CMS database tables. CMS passes input snapshots (document reference, reference sections).
2. No CMS or use-case logic in the engine. CMS use cases are files in `workflows/`.
3. Tools never call other tools. The workflow connects them.
4. Tools reach storage and LLMs only through `ports/`. No credentials, URLs or prompts hardcoded in the engine.
5. Document text is untrusted. It is passed as data (`LLMRequest.untrusted_data`), never as instructions.
6. Document references use `object_key` under an agent prefix, never free paths or URLs.

## Layout (`src/agent_studio/`)
| Folder | Purpose |
|---|---|
| `contracts/` | Shared data models: document, section, claim, evidence, validation, workflow spec |
| `ports/` | Interfaces for storage and LLM |
| `adapters/` | Concrete implementations (local storage now; S3, Anthropic, PostgreSQL, SQS later) |
| `tools/base.py` | The `Tool` interface and `ToolContext` |
| `tools/document/`, `tools/pharma/` | Tools. One folder per tool, with its own `schemas.py`, prompts and tests |
| `runtime/` | Tool registry, single-tool executor, workflow loader (engine comes next) |
| `application/`, `worker/` | Job services and queue worker (later) |
| `api/` | FastAPI app. `/health` and a read-only tool catalogue for now |
| `core/` | Settings, logging, exceptions |
| `bootstrap.py` | The only place that registers tools and chooses implementations |

Dependency direction: `api / cli / worker -> application -> runtime -> tools -> ports -> contracts`.
Adapters implement ports and are wired in `bootstrap.py` only.

## Data flow
```
PI:      pdf.extract -> document.normalize -> section.extract -> output.validate
Harvest: pdf.extract -> document.normalize -> claim.extract -> evidence.map -> output.validate
```
Both workflows reuse the first two tools and the last one. Files: `workflows/*.yaml`.

## Tool names (fixed)
`pdf.extract`, `document.normalize`, `section.extract`, `claim.extract`, `evidence.map`, `output.validate`, all at `1.0.0`.

## Later phases (not in this foundation)
Workflow engine, PostgreSQL schema and Alembic migrations, transactional outbox, SQS worker with leases and retries, authenticated job API (`/v1/jobs`), S3 and Anthropic adapters, CMS integration, Studio UI.
