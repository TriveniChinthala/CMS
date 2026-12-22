# Cms_agent (Agent Studio)
Independent AI processing platform. The CMS calls it over REST for PI Documents and Harvest Claims. It contains no CMS business code and never touches the CMS database.

Read `docs/architecture.md` and `CONTRIBUTING.md` before you start.

## Local start
Python 3.12 or newer.
```
python -m venv .venv
# Windows: .venv\Scripts\Activate.ps1      Mac/Linux: source .venv/bin/activate
python -m pip install -e ".[dev]"
pytest -q
agent-studio list-tools
uvicorn agent_studio.api.main:app --reload
```
Swagger: http://localhost:8000/docs. Health: http://localhost:8000/health.

Copy `.env.example` to `.env` if you need to change settings. Local runs read documents from `local_data/` (git-ignored) and need no AWS.

Run one tool once it exists:
```
agent-studio run-tool pdf.extract@1.0.0 --input my_input.json
```

## Status
The foundation includes contracts, a tool registry and single-tool executor, two workflow specs,
local storage, CLI, API skeleton, and CI. The [job pipeline](src/agent_studio/worker/README.md)
runs versioned YAML workflows through PostgreSQL, a transactional outbox, and an SQS worker.
The [CMS job API](docs/job-api.md) handles authenticated submissions, status, and results.
The two-step example uses local stub tools. `section.extract@1.0.0` also runs directly
on a normalized document and PI taxonomy. A synthetic input is available at
[`tests/fixtures/section_extraction.json`](tests/fixtures/section_extraction.json).

The remaining tools, the Express CMS integration, and the Studio UI
are still pending.
Dependencies are bounded, not locked. Add a lock file before deployment.
