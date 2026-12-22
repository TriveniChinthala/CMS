# C07 adapter preparation for Pursotham

This is a reviewable modification of the existing `agent-studio` adapters, not a second worker or installable competing adapter package. Nothing has been applied to Pursotham's workspace. No REST service, workflow execution, checkpoints, leases, reconciliation or business imports are included.

## Source and files to share

Source: existing exported `agent-studio` snapshot under `Documents/ChatGPT/CMS-AGENTS/inspection-evidence/agent-studio`. Its accompanying project status records branch `agent-studio` at `268deb9`; the current remote tip could not be verified. The current task and December 13 CMS contracts supersede the snapshot's older polling/separate-frontend architecture notes. No Git operations were used.

Replace these existing modules only after owner review against his current files:

- `patch/src/agent_studio/adapters/sqs_job_queue.py`
- `patch/src/agent_studio/adapters/s3_storage.py`
- `patch/src/agent_studio/ports/job_queue.py`

Add the small explicit SDK-client factory module:

- `patch/src/agent_studio/adapters/aws_clients.py`

`upstream/` retains the three exact source originals for review, and `C07_ADAPTER_CHANGES.diff` describes the changes. The existing strict DocumentRef/error modules are imported from the source snapshot during tests; no tool or document contract implementation has been duplicated. The tests also pass the frozen foundation's canonical `DocumentRef` into the adapter.

## SQS handoff

Call `build_cms_queues` with the existing CMS configuration names `AGENT_REQUESTS_QUEUE_URL`, `AGENT_RESPONSES_QUEUE_URL`, `AGENT_SQS_REGION` / `AWS_REGION`. URLs must be distinct HTTPS endpoints. Missing configuration fails before creating a client. Factories use three total SDK attempts and bounded timeouts; there is no additional application retry loop or worker scheduling here. Injected clients remain caller-owned and must be closed by the owner's bootstrap/shutdown.

Canonical messages contain exactly `{event_id:<UUID>,job_id:<UUID>,type:start|resume|done}`. Request deliveries retain the event ID and type. Response publication accepts `CompletionMessage(type='done', ...)`, with the durable outbox ID supplied by the caller. Transport never invents new event IDs. FIFO deduplication uses the event UUID and grouping uses the job UUID.

Worker integration points, to be applied by Pursotham:

1. Consume `delivery.type` and `delivery.event_id` in his existing worker. Do not keep publishing/receiving the older `{job_id}` envelope.
2. Invoke `extend_visibility(delivery, seconds)` from his existing worker scheduling mechanism, within SQS's 1..43200-second bound. This adapter does not start a heartbeat loop or renew any database lease.
3. Call `acknowledge(delivery, durable_processing_confirmed=True)` only after his own durable processing contract permits acknowledgment. Missing/false confirmation is rejected; receipt deletion failure remains retryable. The adapter does not inspect or manufacture a database transaction.
4. Publish a done envelope using the same UUID as the worker's committed `agent-responses` outbox row. The CMS consumer checks that outbox/job/result identity.
5. Adapt his bootstrap to the new queue-port signatures. The older snapshot acknowledges immediately after claim; this has deliberately not been edited in the protected worker.

Malformed, extra-field, wrong-direction and unusable receipt messages are left unacknowledged for the configured redrive policy. Logs contain message IDs, not bodies. SDK/provider details are replaced with safe transport errors. Existing legacy branch DLQ classes are retained, but their numeric-event contract has not been adopted as a new CMS DLQ policy. DLQ provisioning and worker retry policy remain owner responsibilities.

## S3 handoff

`S3Storage` retains the existing storage-port methods `read_document(ref)` and `write_artifact(execution_id,name,data,content_type)`. It is now bound to one trusted positive tenant ID, UUID job ID, exact authorized frozen references, and authorized source prefixes. Its constructor changes must be composed in the owner's bootstrap; the old global `build_storage(settings)` call is not a drop-in match.

Use `S3Storage.from_cms_manifest` only with `execution_jobs.input_manifest` loaded from a trusted, tenant-scoped CMS job. It resolves canonical refs in `inputs` against matching CMS asset/PI provenance and `references[].storage.{bucket,region,object_key}`. Ambiguous or missing bindings fail closed. `source_prefixes` is an explicit trusted bucket-to-prefix allowlist for that tenant, supplied by host/worker configuration, never a browser value. Current CMS forms include `<tenantStoragePrefix><tenant>/<document>/...` and `<tenantStoragePrefix>pi-attachments/<tenant>/...`. Prefixes must include the tenant path segment and end in `/`. Do not infer tenant ownership from arbitrary object-key substrings or accept a whole shared bucket as a prefix.

Create bounded clients with `build_cms_s3_client(frozen_region)`; use approved credentials/IAM outside the manifest. The artifact bucket/prefix are explicit constructor arguments sourced from `AGENT_ARTIFACTS_S3_BUCKET` and `AGENT_ARTIFACTS_S3_PREFIX`. Result keys are exactly `<artifactPrefix><tenant>/<job>/<name>`, matching the CMS download guard, without the old extra `artifacts/` segment. The method rejects a different execution ID, unsafe key segments, URI/encoded traversal forms and control characters. No ACL or retention changes are made.

Reads use only an exact allowlisted reference. Caller changes to document, key, CMS revision or checksum fail before S3. Frozen buckets and complete object keys are used as supplied; tenant prefixes are not added twice. Reads are byte-bounded, close response streams and verify SHA-256 when present. The default byte cap is 128 MiB and is configurable through `max_input_bytes`.

`DocumentRef.version_id` is the CMS revision. It is NEVER passed to S3 as VersionId. An optional `FrozenInputReference.aws_version_id` is separate trusted storage metadata; `from_cms_manifest` does not invent or populate it because the current CMS wire contract does not provide one. Do not populate it from the CMS revision or enable a new retention policy in this patch.

### Unresolved source immutability

The current CMS PI attachment route overwrites `pi-attachments/<tenant>/<piId>.pdf`. A pinned PI revision and object key with a null checksum do not prove immutable bytes. This patch can authorize that exact object, but cannot prove its historical content. CMS/worker owners must agree an actual storage VersionId, checksum, or staging/retention contract before claiming immutable PI execution. No such policy was invented, and no backend staging or retention change was made here.

## Tests and boundaries

Run with Python 3.12 and the test-only versions in `requirements-test.txt`:

```
$env:PYTHONDONTWRITEBYTECODE='1'
.venv/Scripts/python.exe -B -m pytest -q tests
.venv/Scripts/python.exe -B -m ruff check patch tests
.venv/Scripts/python.exe -B -m ruff format --check patch tests
```

The overlay test harness imports unchanged contracts/errors from the recorded local snapshot. To test against another owner-approved snapshot, set `C07_UPSTREAM_SRC` to its `src` directory and `C07_FOUNDATION_ROOT` to the directory containing the frozen `foundation` package. The recorded baseline remains evidence of the originally inspected files. This handoff does not automatically patch any source tree.

Actual result: **42 passed**, using mocks and botocore `Stubber` with explicit synthetic credentials and a non-production test endpoint. SDK retry limits are verified as configuration; live retries/AWS access were not exercised. The full CMS backend suite was not repeated. Current-branch merge, worker durable ack/visibility hooks, committed done outbox publication, real SQS/S3/IAM, source immutability, and retention remain joint integration dependencies.
