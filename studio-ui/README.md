# Standalone Agent Studio

This local workspace uses the existing Agent Studio API, PostgreSQL, and SQS worker.
It can run independently of the CMS UI and Express backend. The standalone Express
server serves the editor and calls the Python API with the configured service token.

## Start the services

Use Node.js 22.9 or later. From the repository root, configure the Agent Studio database,
CMS service token, and SQS request queue as described in the job API documentation.
Start the Python services in separate terminals.

```text
alembic upgrade head
uvicorn agent_studio.api.main:app --host 127.0.0.1 --port 8000
python -m agent_studio.worker publish-jobs
python -m agent_studio.worker run-workflow-worker
```

Copy `studio-ui/.env.example` to `studio-ui/.env`. Set `AGENT_STUDIO_CMS_API_TOKEN` to
the same value used by FastAPI. Set `AGENT_STUDIO_API_URL` if the Python API runs on a
different origin. Express listens on `127.0.0.1` for local development.

```text
cd studio-ui
npm ci
npm start
```

Open [Agent Studio](http://127.0.0.1:3000) in your browser. The editor starts with a PI
workflow that uses `section.extract` and `output.validate`. You can start a new workflow,
add registered tools from the library, and configure inputs, step bindings, and output.
Use **Edit JSON** for direct editing of the full definition.

## Run the PI workflow locally

1. Keep the starter workflow or enter a new workflow ID in **Workflow settings**.
2. Select **Validate**, then **Publish version**.
3. Select **Run workflow**, load `tests/fixtures/section_extraction.json` as the inputs,
   and choose **Queue run**.
4. Open **Runs** to see the job status and JSON result. The list of recent runs stays
   in the current page. After a reload, use **Open a job** with the job ID.

The starter uses a normalized document and the fixture supplies it directly. The run
should return two PI sections and a passing validation report without an LLM key.
To edit a previously published workflow, open the version by ID and increment the
version before publishing changes. Jobs always run the version they were submitted with.

Run the Express tests with `npm test` inside `studio-ui`.

## Receive job completion events

Apply migration `0009_completion_outbox` with `alembic upgrade head`. Set
`AGENT_STUDIO_SQS_RESPONSE_QUEUE_URL` to the same standard SQS queue in the worker,
outbox publisher, and Express environments. Use a queue distinct from the request
and exhausted-job queues. For local emulation, set `AWS_ENDPOINT_URL_SQS`,
`AWS_REGION`, and test credentials in the process environments. The publisher
needs `sqs:SendMessage`.
Express needs `sqs:ReceiveMessage` and `sqs:DeleteMessage`.

A successful job and its response event are committed in the same PostgreSQL
transaction. The publisher sends `{"type":"job.completed","event_id":"123","job_id":"…"}`.
Express records one completion per job in a local SQLite inbox before acknowledging
SQS. Use `STUDIO_COMPLETION_DB` to set a persistent file path. Reuse the file on
restart to preserve deduplication. The standalone service uses a local inbox. A
multi-instance CMS consumer should enforce the same uniqueness in its shared database.

`GET /api/jobs/:id/completion` returns the recorded event ID and receive time.
It returns `404` while the event is pending and `503` when the queue is
unconfigured. Fetch the workflow output through the existing
`GET /api/jobs/:id/result` endpoint.

### Recover completion events from the dead-letter queue

Create a dedicated standard SQS queue for completion failures. Set
`AGENT_STUDIO_SQS_RESPONSE_DEAD_LETTER_QUEUE_URL` in the operator environment in
addition to the response queue URL. Run these commands from `studio-ui`.

```text
npm run completion-dlq:configure
npm run completion-dlq:replay
```

The configure command sets the response queue's SQS redrive policy. It defaults
to five receives and accepts `STUDIO_COMPLETION_MAX_RECEIVES` to change the limit.
SQS moves deliveries that Express repeatedly leaves unacknowledged to the
completion DLQ. Use a dedicated DLQ for this response queue.

After resolving the processing failure, run replay to return one valid message
to the response queue. The command preserves the original job and event IDs and
deletes the DLQ copy after the send succeeds. If both copies reach Express, the
SQLite inbox still holds one completion per job. Invalid messages remain in the
DLQ for operator inspection. The replay command reports `empty` if its poll finds
no available message.

The configure operator needs `sqs:GetQueueAttributes` on both queues and
`sqs:SetQueueAttributes` on the response queue. The replay operator needs
`sqs:GetQueueAttributes` on both queues, `sqs:ReceiveMessage` and
`sqs:DeleteMessage` on the DLQ, and `sqs:SendMessage` on the response queue.

### Monitor completion processing and replay

Express and the replay command write JSON events to stderr. Their counters use
the `AgentStudio/Completion` Embedded Metric Format namespace. Job, event, and SQS
message IDs are log fields. Message bodies and receipt handles are omitted.

| Event | Counter |
| --- | --- |
| `completion.processing_failed` | `CompletionProcessingFailures` |
| `completion.receive_failed` | `CompletionReceiveFailures` |
| `completion.replayed` | `CompletionEventsReplayed` |
| `completion.replay_rejected` | `CompletionReplayRejected` |
| `completion.replay_failed` | `CompletionReplayFailures` |

The Python outbox publisher emits `CompletionPublishFailures` in
`AgentStudio/Worker` if it cannot send a completion to SQS. To monitor DLQ depth,
give the Python API and the independent health monitor the same completion DLQ URL.
Run `python -m agent_studio.worker monitor-health` from the repository root.
The monitor raises `completion_dlq_depth` at one message by default and clears
the alert when the queue falls below that threshold. Configure
`completion_dlq_depth_threshold` in `AGENT_STUDIO_WORKER_HEALTH` to change it.
