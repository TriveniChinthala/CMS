# Queue consumer entry point
Use a dedicated development PostgreSQL database and standard SQS request queue. Install
`cms-agent[infra]`. Set `AGENT_STUDIO_DATABASE_URL` to a
PostgreSQL connection string, `AGENT_STUDIO_SQS_REQUEST_QUEUE_URL` to the request queue
URL, and configure the AWS SDK region and credentials. Keep `AGENT_STUDIO_ENV=local`
for the stub commands. From the repository root, apply the migration with
`alembic upgrade head`.

Save a JSON object such as `{"text":"Hello   agent studio"}` in `local_data/stub.json`,
then run the two-step YAML example:

```text
python -m agent_studio.worker submit-workflow --workflow workflows/examples/two_step_stub.yaml --input local_data/stub.json
python -m agent_studio.worker publish-jobs --once
python -m agent_studio.worker run-workflow-worker --workflow workflows/examples/two_step_stub.yaml --stub-tools --once
python -m agent_studio.worker job-status <job-id>
```

Use the job ID printed by submission. The result should report `completed` and contain
`{"text":"Hello agent studio","word_count":3}` under `result.output`. Omit `--once` to
run the publisher and worker as separate continuous processes. Keep the publisher running
for recovery of expired jobs. Add a `--workflow` argument for each version the worker
should serve. Use identical YAML for submission and execution, and bump its version when
changing the definition. The `--stub-tools` flag is restricted to the local environment.
The existing `submit-stub` and `run-stub-worker` commands still run the original echo stub.

Submission saves the job and dispatch event together. The publisher retries unmarked
outbox entries, so SQS can receive duplicates. The worker claims a job before acknowledging
the message. The attempt number and lease protect writes from stale workers.
Each YAML step's output is committed before the next step starts. A replacement worker
loads the saved outputs and runs the first unfinished step. A crash during a tool call
or before its checkpoint commits can repeat that tool.

## Worker retries

Set the same `AGENT_STUDIO_WORKER_RETRY` policy on the publisher and worker. The default
is `{"max_attempts":3,"initial_seconds":5,"max_seconds":60}`. The attempt limit includes
the first claim. A retryable failure schedules a new SQS dispatch after the initial delay,
doubling the delay for each subsequent failure up to the cap. PostgreSQL saves the retry
time and dispatch together. A duplicate SQS message cannot claim the job early.

Tool timeouts, transient S3 failures, and retryable Claude API errors use this policy.
Input errors and invalid tool output fail immediately. When a worker loses its lease,
the publisher can requeue the job as soon as the lease expires, using the same attempt
limit. Set `max_attempts` to `1` to disable additional job attempts. Apply the latest
database migration before starting the publisher and workers.

## Dead-letter queue and replay

Provision a dedicated standard SQS queue for exhausted jobs and set
`AGENT_STUDIO_SQS_DEAD_LETTER_QUEUE_URL` for the publisher and replay command. Use a
separate queue for SQS-native redrive of invalid request messages. The worker records
retry exhaustion in the same PostgreSQL transaction as the dead-letter outbox event.
The publisher sends the job and event IDs to SQS. Events wait in the outbox if the
application dead-letter queue is unconfigured or temporarily unavailable.

After resolving the failure, run this command to replay one dead-letter message.

```text
python -m agent_studio.worker replay-dead-letter
```

Replay keeps the job ID, workflow version, and step checkpoints. It grants a fresh retry
budget and preserves the lifetime attempt count. The dispatch goes through the usual
outbox publisher and request queue. The command acknowledges the message after PostgreSQL
commits the replay. A duplicate dead-letter message for that event is safe to consume.
The `unavailable` response leaves the message for another attempt or operator review.

## Dispatch reconciliation

The publisher checks for unclaimed jobs on startup and every 30 seconds by default.
When a queued job's latest request was published over five minutes ago, the reconciler
stages a replacement if the job has no pending request. Concurrent publishers can only
stage one replacement for the same event. Pending retry delays are respected.

When a publisher leaves an outbox event unfinished, a publisher can reclaim the
original event after its lease expires. The default lease is 30 seconds. Late or
duplicate SQS deliveries still go through the worker's atomic job claim.

Configure the timings with `AGENT_STUDIO_DISPATCH` using this default JSON value.

```json
{"outbox_lease_seconds":30,"pickup_timeout_seconds":300,"reconcile_interval_seconds":30}
```

Set the pickup timeout above the normal queue wait for the environment. Apply migration
`0007_dispatch_reconciliation` before starting publishers. `publish-jobs --once` runs a
reconciliation pass and publishes at most one outbox event.

## Retry and replay telemetry

The worker, publisher, and replay command emit JSON events on stderr. Job and outbox IDs
link related events across processes. The CloudWatch Embedded Metric Format samples use
namespace `AgentStudio/Worker` and a single `service` dimension. Keep logging at `INFO`
and ship individual JSON lines to CloudWatch Logs to aggregate the samples.

| Event | Metric |
| --- | --- |
| `job.retry_scheduled` | `JobsRetryScheduled` and `JobRetryDelay` in seconds |
| `job.retries_exhausted` | `JobsRetriesExhausted` |
| `dead_letter.published` | `DeadLetterMessagesPublished` |
| `dead_letter.publish_failed` | `DeadLetterPublishFailures` |
| `job.replayed` | `JobsReplayed` |
| `dead_letter.replay_duplicate` | `DeadLetterReplayDuplicates` |
| `dead_letter.replay_unavailable` | `DeadLetterReplayUnavailable` |
| `outbox.reclaimed` | `OutboxClaimsRecovered` |
| `job.dispatch_reconciled` | `QueuedJobsReconciled` |

Retry and exhaustion events include the workflow version, lifetime attempt number, and
attempt within the current retry budget. Lease recovery emits the same events with
`error_type: LeaseExpired`. A replay counts when PostgreSQL commits it. A subsequent
redelivery can count as a duplicate without increasing `JobsReplayed`.

## Operational health and alerts

Use `GET /v1/ops/health` with the CMS service token. It returns `200` when the checks
are healthy or `503` with the affected checks when a threshold is exceeded or a probe
fails. `GET /health` remains the liveness probe. A deployment without a configured DLQ
reports its depth check as `not_configured`.

Apply migration `0008_outbox_ready_at`, then run the independent monitor. Add `--once`
to print a single health report instead of polling continuously.

```text
python -m agent_studio.worker monitor-health
```

Configure `AGENT_STUDIO_WORKER_HEALTH` with these defaults.

```json
{"queued_age_seconds":600,"outbox_age_seconds":120,"dlq_depth_threshold":1,"completion_dlq_depth_threshold":1,"check_interval_seconds":60}
```

Queue age starts when a job is eligible for dispatch. Outbox age starts when an event
first becomes eligible, so a new publish lease cannot hide a persistently stuck event.
Migration initializes existing events from their stored availability times.
DLQ depth sums the approximate visible, in-flight, and delayed counts from SQS.
The monitor needs `sqs:GetQueueAttributes` on the configured DLQ.

Set `AGENT_STUDIO_SQS_RESPONSE_DEAD_LETTER_QUEUE_URL` in the API and health monitor
environments to monitor the completion DLQ independently. The monitor emits
`CompletionDeadLetterQueueDepth` and raises the `completion_dlq_depth` alert at
one message by default. It clears the alert when depth drops below the configured
threshold. The depth includes visible, in-flight, and delayed messages. The
monitor and API need `sqs:GetQueueAttributes` on the completion DLQ.

Each poll emits the gauges `OldQueuedJobs`, `OldestQueuedJobAge`, `StuckOutboxEvents`,
`OldestOutboxEventAge`, and `DeadLetterQueueDepth` when measured. `pipeline.alert_raised`
and `pipeline.alert_cleared` report threshold transitions and probe failures. A
continuously active alert is logged once per monitor process. Ship the JSON logs to
CloudWatch Logs for aggregation and notification routing.

To use S3, install the `infra` extra and set `AGENT_STUDIO_STORAGE_BACKEND=s3`,
`AGENT_STUDIO_S3_BUCKET`, and `AGENT_STUDIO_S3_PREFIX` in the worker environment. The
worker uses the AWS SDK credential chain. A submitted `DocumentRef.object_key` is the
full bucket-relative key under that prefix. Optional `version_id` selects a version,
and optional `sha256` verifies the downloaded bytes. Artifact writes return a key of
the form `<prefix>/artifacts/<job-id>/<name>`.

For live Harvest jobs, install `cms-agent[infra,llm]` and inject
`AGENT_STUDIO_ANTHROPIC_API_KEY` into the worker environment. Set
`AGENT_STUDIO_ANTHROPIC_MODEL_ALIASES` to a JSON mapping from aliases to Claude model IDs
that support structured outputs. Harvest uses the `default-large` alias by default.
Set other aliases per tool through the workflow step's `config.model_alias`.

To run the integration tests, install the `dev`, `infra`, and `llm` extras and set
`AGENT_STUDIO_TEST_DATABASE_URL` to a dedicated empty PostgreSQL database. Run
`pytest -q tests/test_job_pipeline.py`. These tests apply the migration, exercise the
real database, and use a stubbed SQS SDK client. The crash test hard-stops a worker
process after its first checkpoint, expires its lease, and verifies the replacement's
tool calls. To run the crash test with an SQS emulator, also set
`AGENT_STUDIO_TEST_SQS_ENDPOINT_URL` to the emulator's local endpoint.
