# CMS job API

The [standalone Agent Studio UI](../studio-ui/README.md) uses these endpoints while the
CMS frontend and backend are unavailable.

The Express backend calls Agent Studio over HTTPS using
`Authorization: Bearer <CMS service token>`. Keep this token in backend configuration.
The token represents one trusted CMS service and grants access to that service's jobs.
The CMS applies end-user permissions before submitting or reading them.

Apply the database migrations with `alembic upgrade head`. Configure FastAPI with
`AGENT_STUDIO_DATABASE_URL` and `AGENT_STUDIO_CMS_API_TOKEN` (at least 32 characters).
To use local YAML definitions as well, set `AGENT_STUDIO_JOB_API_WORKFLOW_FILES` to a JSON
array of approved YAML paths and configure the worker to load those same versions.
Job submissions and workflow definitions are limited to
1 MiB by default. Override it with `AGENT_STUDIO_JOB_API_MAX_BODY_BYTES` if needed.

| Request | Behavior |
| --- | --- |
| `POST /v1/jobs` | Accepts JSON and an `Idempotency-Key` header. Returns `202`, the job status, and a `Location` header for polling. The job and its dispatch event commit together. |
| `GET /v1/jobs/{id}` | Returns `200` with status, attempt count, and any terminal error. |
| `GET /v1/jobs/{id}/result` | Returns `200` with the result after completion. Returns `409` with the current status while the result is unavailable. |

Generate an idempotency key per logical submission and reuse it on retries. A retry
with the same workflow version and inputs returns the existing job. Reusing the key
with different inputs or a different workflow returns `409`. Unknown jobs return `404`.
Invalid credentials receive `401`. A job API without configuration returns `503`.

## Local smoke test

Set `AGENT_STUDIO_ENV=local` and `AGENT_STUDIO_JOB_API_ALLOW_STUB_TOOLS=true`. Configure
`AGENT_STUDIO_JOB_API_WORKFLOW_FILES` as `["workflows/examples/two_step_stub.yaml"]`.
Start `uvicorn agent_studio.api.main:app`, the outbox publisher, and the YAML worker
with the example YAML and `--stub-tools`, as shown in the [worker guide](../src/agent_studio/worker/README.md).

Submit this JSON to `POST /v1/jobs` with the bearer token, `Content-Type: application/json`,
and a unique `Idempotency-Key`:

```json
{
  "workflow_id": "two_step_stub",
  "workflow_version": 1,
  "inputs": {"text": "Hello   agent studio"}
}
```

Poll the returned `Location` until the job is `completed`, then append `/result`.
The output should be `{"text":"Hello agent studio","word_count":3}`.

## PI workflow with normalized input

Configure `AGENT_STUDIO_JOB_API_WORKFLOW_FILES` to include
`workflows/pi_from_normalized.yaml` and run the worker with
`--workflow workflows/pi_from_normalized.yaml`. Submit `workflow_id: pi_from_normalized`
and `workflow_version: 1`, with the contents of
[`tests/fixtures/section_extraction.json`](../tests/fixtures/section_extraction.json) as the
`inputs` object. Poll and fetch the result through the same endpoints. The expected output
contains two sections with source block IDs and a passing `validation` report. This
workflow starts after PDF extraction and normalization.

### PI required-section coverage

Load `workflows/pi_from_normalized_v2.yaml` in the API and worker to run coverage from an
existing normalized document. Submit `workflow_id: pi_from_normalized` and
`workflow_version: 2`. Include the same `document` and `taxonomy` inputs as version 1,
plus `required_section_codes`, an array of exact codes from the supplied taxonomy. For the
existing fixture, use `["4.1", "4.4"]` to require both extracted sections.

The result includes `coverage` with `passed`, `covered_codes`, `missing_codes`,
`review_codes`, and `issues`. A required section needs review if it is repeated, empty,
or flagged by extraction. A missing or unknown code, an empty policy, or a taxonomy
mismatch produces a coverage failure. The job still completes and returns the report for
review. The separate `validation` result checks page ranges and source blocks.

The PDF workflow uses the same coverage check in `workflows/pi_extraction_v2.yaml` after
the registered `pdf.extract` and `document.normalize` steps.

### PI Extraction v2 from an S3 PDF

With the `dev` and `infra` extras installed, set `AGENT_STUDIO_TEST_DATABASE_URL` to a
dedicated empty PostgreSQL database. Set `AGENT_STUDIO_TEST_SQS_ENDPOINT_URL` to use a
local SQS emulator. The default test uses stubbed SQS responses.

```text
python -m pytest -q tests/test_job_pipeline.py -k "pi_extraction_from_pdf and v2"
```

The test submits `pi_extraction` version `2` with the fixture taxonomy and required codes.
The S3 mock serves [`pi_extraction.pdf`](../tests/fixtures/pi_extraction.pdf) to the real
worker. The assertions cover a section spanning two pages, a second section beginning
on page 2, an unassigned preamble, table content, both required codes, and the exact
source block IDs and checkpoints. No LLM is needed for this workflow.

### PI Extraction v3 with PDF layout

Load `workflows/pi_extraction_v3.yaml` in the API and worker and submit `pi_extraction`
version `3` with the same inputs as v2. It uses the team’s PI splitter, pinned to
the logic from `ad220c2`, with line geometry and source block IDs from
`pdf.extract@2.0.0`. It uses subsection granularity and runs the existing output
validation and coverage checks. The original v2 workflow can be loaded alongside it.

The v3 PDF reader detects two-column regions separated by a central gutter. It
reads the left column before the right while retaining the original block IDs.
The multi-column fixture covers a spanning introduction, sections that continue
across columns and pages, and tables in both columns.

```text
python -m pytest -q tests/test_job_pipeline.py -k pi_extraction_from_pdf
```

## Harvest Claims workflow with normalized input

Configure `AGENT_STUDIO_JOB_API_WORKFLOW_FILES` to include
`workflows/harvest_from_normalized.yaml`. Submit `workflow_id: harvest_from_normalized`
and `workflow_version: 1`. For a local test, copy `input.source` and `input.sections`
from [the test fixture](../tests/fixtures/harvest_validation.json) to the request's
`inputs.document` and `inputs.reference_sections`, respectively.

Run the outbox publisher and start the worker from the repository root with the
test-only LLM harness:

```text
python -m tests.harvest_worker run-workflow-worker --workflow workflows/harvest_from_normalized.yaml --once
```

Install the `llm` extra for this smoke test. It runs the Anthropic adapter through
the SDK's mocked HTTP transport with a test credential, so a Claude API key is not needed.
The fixture returns two claims and a passing validation report. The worker runs the three
registered tools with model responses from
[`tests/fixtures/harvest_workflow_responses.json`](../tests/fixtures/harvest_workflow_responses.json).

### Harvest Claims duplicate check

Load `workflows/harvest_from_normalized_v2.yaml` in the API and worker, and submit
`harvest_from_normalized` version `2` with the same inputs as version 1. The response adds
`duplicates.groups`. Each occurrence includes the claim ID, original quote, page number,
and source block IDs. Groups contain matching quotes at two or more distinct source
locations. The comparison ignores case and whitespace and preserves numbers and
punctuation. Paraphrases require human review. Every original claim still goes through
evidence mapping and output validation.

The PDF workflow includes the same check in `workflows/harvest_claims_v2.yaml` after
the PDF extraction and normalization steps.

## Harvest Claims from an S3 PDF

With the `dev`, `infra`, and `llm` extras installed, point
`AGENT_STUDIO_TEST_DATABASE_URL` at a dedicated empty PostgreSQL database. Run the
integration test with this command.

```text
python -m pytest -q tests/test_job_pipeline.py -k harvest_pdf
```

The test submits a versioned S3 document reference and PI sections to `harvest_claims`
versions `1` and `2`. The S3 mock serves
[`harvest_promotional.pdf`](../tests/fixtures/harvest_promotional.pdf). The version `2`
test verifies an empty duplicate report for the original PDF, then appends a copy of
its first page in memory to verify a duplicate group spanning pages 1 and 3. Each
occurrence keeps its own claim ID, source block, and evidence assessment. Set
`AGENT_STUDIO_TEST_SQS_ENDPOINT_URL` to run against a local SQS emulator. The default
test uses stubbed SQS responses.

The worker uses the registered `pdf.extract` and `document.normalize` tools. Extraction
assigns stable source block IDs, and normalization preserves them in the reading order
and in the claims' source references. The harness uses the S3 and Anthropic adapters
with mocked provider responses. AWS and Claude credentials are unnecessary for the test.

## Publish workflows from the CMS

The CMS backend calls the workflow API with the same Bearer token used by the job API.
Keep that service token on the CMS backend and use CMS permissions to decide who may
publish and run workflows. Workflow IDs and versions are shared within an Agent Studio
database.

| Endpoint | Behavior |
| --- | --- |
| `GET /v1/workflows/tools` | Lists registered tool versions with input, output, and optional configuration schemas. Includes the workflow input type catalog. |
| `POST /v1/workflows/validate` | Checks a workflow definition without storing it. Invalid definitions return `422`. |
| `POST /v1/workflows` | Publishes a definition in PostgreSQL. Returns `201` on creation, `200` on an identical retry, or `409` when that version has a different definition or is reserved by a configured YAML file. |
| `GET /v1/workflows/{workflow_id}/versions/{version}` | Returns a published definition. |

The request is the workflow definition as JSON. It uses the same `id`, `version`,
`inputs`, `steps`, and `output` fields as a YAML workflow. Each step names an exact
registered tool version. Use `${input.name}` for workflow inputs and
`${steps.step_id.output.field}` for an earlier step's output. Submit the same definition
to validate and publish. To edit a published workflow, send the changed definition with
a new positive integer `version`.

After applying `alembic upgrade head`, start the job API with the PostgreSQL URL and CMS
token. `AGENT_STUDIO_JOB_API_WORKFLOW_FILES` is optional for published workflows. Start
the publisher and worker with the same database and SQS request queue settings.

```text
python -m agent_studio.worker publish-jobs
python -m agent_studio.worker run-workflow-worker
```

Submit a job through `POST /v1/jobs` using the published `workflow_id` and
`workflow_version`. PostgreSQL pins the job to that version. The worker loads the
definition when it receives the SQS message and uses the pinned version on retries
and resume. Add `--workflow path/to/workflow.yaml` for each existing YAML workflow
the same worker should support.
