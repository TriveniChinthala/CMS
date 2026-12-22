# Triveni's consolidated CMS Agent Studio handoff

Start here, Pursotham. Prepared 13 December 2026. Working copy: `C:\Users\Chinthala Triveni\Desktop\CMS_Agent_Backend_Integration`. This document is the main explanation for the entire delivery and how to continue while Triveni is unavailable.

**Current integration preflight: BLOCKED.** Independent CMS implementation/preparation is complete at its tested boundary. No actual aligned Worker or cloud execution has occurred from CMS. This packaging task changed no implementation and reran no tests. The three source ZIPs are cumulative layers,not separate applications.

## 1. Objective and architecture

Complete native Agent Studio in the existing CMS,using dynamically configured canonical YAML workflows for single-tool and multi-tool agents,tenant authorization,asynchronous execution,monitoring,review and explicitly confirmed imports. All REST APIs belong to the existing Node backend. Pursotham's existing Python Worker/Workflow Engine owns execution and authoritative result persistence. Communication is AWS SQS;reuse existing PostgreSQL,S3,BaseTool,Registry,ToolContext,shared contracts and tools. No parallel REST server,engine,registry or schema.

One React workspace at `/app/agent-studio` contains Agents (Pursotham),Jobs and Approvals (Triveni). Preserve white sidebar,navy header,search,tenant theme,typography,auth,API client and React Query provider. Pursotham owns shell,Agents,AI Designer,visual/YAML editor,canvas and navigation. Delivered panels mount inside that workspace;the isolated harness is not a production application. Existing synchronous PI/Harvest remains active until joint acceptance.

## 2. Complete Triveni delivery

| Area | Delivered scope | Master/source location |
|---|---|---|
|Foundation|BaseTool,Registry,ToolContext,shared contracts,canonical YAML schema/validation,fixtures/tests.|02_SHARED_FOUNDATION|
|Tools|pdf_extract,pi_section_extract,chunker,llm_task,source_verifier,claim_finder,evidence_evaluator,duplicate_check,coverage_validator,safety_check,human_approval,output_formatter;schemas,metadata,dependencies,examples/tests.|03_REUSABLE_TOOLS|
|Database|Integrated200?202 migrations,13 agent tables,tenant/composite constraints,FORCE RLS,published immutability,registry seed,restricted Worker provisioning.|04_DATABASE and backend|
|Management/Designer backend|Agent/draft/version/publish,tool catalog,YAML validation,feature bindings,model aliases,prompt revisions and tenant-aware AI draft generation;no automatic publication/execution.|05_CMS_BACKEND plus incrementals|
|Jobs/transport|Authorized pinned jobs,idempotency,transactional request outbox,SQS dispatch/backoff,matching response dedup/finalization,monitoring/results/usage/artifacts,cancellation request,audit/operations/runtime/shutdown.|All backend layers|
|Review/import|Eligible approval,password verification,atomic approved resume;explicit reviewed draft claims and append-only PI sections with tenant/source/audit/replay safeguards.|Backend/frontend layers|
|Frontend/security|Trusted session capabilities,task-scoped approval-only review,JobsPanel/details/steps/logs/results,ApprovalsPanel/review,ReviewImportPanel,API/types/query keys and isolated browser harness.|07_CMS_FRONTEND plus incrementals|
|C07|Historical-source adapter patches,original review sources,diff,controlled tests/config/instructions/blockers.|06_SQS_S3_ADAPTERS|
|CMS integration|Smoke workflows,source SHA capture,runtime/artifact guards,inactive feature bridge,resolver prototype,acceptance/config/deployment preparation.|CMS integration incremental|
|Latest blockers|Default-off S3 version pins/source-row checks,unique PI keys,JCS vectors,preflight/local probe,CMS acceptance client,target-major guard,manual resolver review/rollback and approval requests.|Blocker incremental|

There are12 tool candidates but only ELEVEN enabled in the executable production catalog. human_approval remains gated until actual pause/resume and policy acceptance. C07 was prepared against a historical owner snapshot;compare it with your current Worker instead of applying it blindly. No completed engine/tool implementation should be recreated.

## 3. Latest Pursotham status and evidence boundary

Latest user-provided report: **PDF Reader v3 compatibility acceptance233 passed,44 database tests skipped,zero failures. Multicolumn reading-order and rotated-image issues reportedly resolved.** Final source,registration metadata,schemas and acceptance evidence have not been delivered here. Skipped DB tests are not DB passes. Earlier packaged reports saying corrections were ongoing describe older status;this section supersedes that reported status only,not published contracts.

Previously reported: common interface/Registry and Worker/Engine foundation integrated locally;rich and normalized output from one extraction;agreement in principle with D01 restricted resolver,D02 actual VersionId/SHA/retention and canonical JSON hashing. Persistence/checkpoint/fencing alignment was planned. Remaining tool/workflow/approval/cancellation/Designer integration is not demonstrated by Reader compatibility alone. Six differing owner CMS files/current assessment remain absent. Keep pdf_extract@2.0.0 for first transport testing;register v3 separately after final evidence/metadata acceptance.

## 4. Source packages and precedence

Extract into THREE SEPARATE review directories. The master has numbered folders;incrementals use integration-root-relative paths. Map destinations using their manifests. Do not flatten the master or overlay blindly into current checkout.

| Order | ZIP | Files | Bytes | SHA-256 |
|1|`CMS_AGENT_TRIVENI_MASTER_HANDOFF.zip`|403|2992243|`b3424cd1838814fa470df977676e17663f7eb7fdb82373e8d25ca27dafbb41da`|
|2|`CMS_AGENT_CMS_INTEGRATION_HANDOFF.zip`|68|404143|`6aa13e0d636225e2be0d3bb90b9a1ec36fd18f0a14336dce777b489485581a13`|
|3|`CMS_AGENT_BLOCKER_RESOLUTION_HANDOFF.zip`|60|334542|`93b41b539199fa663ac3ffd0e3d1b7456bb296ea4e9b234ce51b676281187314`|

Precedence: **Master -> CMS integration incremental -> Latest blocker-resolution incremental.** Newer applicable changes supersede older handoff versions only AFTER comparing with actual owner files. Preserve newer owner functionality and reconcile overlaps. Existing two archives remain byte-for-byte unchanged,including historical prose/evidence. This main document supplies latest reported status;unapproved contract fields/policies remain gated.

Master covers references/foundation/tools/DB/backend/adapters/frontend/UI/contracts and historical evidence. The latest incremental includes all34 added/modified paths from reports/integration-execution/change-manifest.json,plus needed exact current references and selected final sanitized evidence. Its Manifest.json records relative destination,size and SHA-256. Primary manifests exclude themselves from their own hashes;archive checksums cover them. Baseline/current delta hashes support reconciliation.

## 5. Exact shared contract

CMS owns authorized creation,pins,request outbox,approval/explicit imports and finalization. Worker owns execution,steps/checkpoints,lease/fence enforcement,one authoritative result and durable response outbox. Use integrated CMS migrations200?202;do not apply old standalone196/197 or Worker Alembic alongside them. Compare numbering/ledger against actual combined checkout first.

SQS envelope example (synthetic UUIDs,not a real event):

```json
{"event_id":"00000000-0000-4000-8000-000000000001","job_id":"00000000-0000-4000-8000-000000000002","type":"start"}
```

Only start/resume (CMS requests) and done (Worker responses). DB logical queues agent-requests/agent-responses;actual URLs are configuration. No secrets,document bytes or caller-selected tenant in messages. Preserve UUIDs on retries. Send-before-mark can redeliver;Worker needs durable dedup. Commit authoritative result and matching done outbox before response publication. CMS requires matching event/job/result/outbox and commits dedup/finalization before acknowledgement;unknown/mismatched/premature responses remain unacknowledged for recovery/DLQ handling.

Canonical success COMPLETED;existing DONE compatibility remains. Typical flow PENDING -> QUEUED -> RUNNING -> COMPLETING -> COMPLETED;approval WAITING_APPROVAL -> RESUMING -> RUNNING. Worker outcomes COMPLETED/FAILED/CANCELLED are authoritative. Active cancellation is only requested until Worker confirmation;no cancel SQS event is invented.

Existing session auth and `/api`/`/api/v1` routers remain. Server supplies tenant/effective permissions,including custom roles;caller must not send tenant_id. `/api/auth/me` presentation capabilities are manage/run/approve/import_claims/import_pi_sections. Missing flags fail closed;backend/source guards remain authoritative. Approval-only reviewers use task-scoped projection,not general job access. Existing view-only/external/revoked-session restrictions remain.

Core API shapes (full latest contracts in CMS_AGENT_BACKEND_API_HANDOFF.md):

```text
GET  /api/agent-studio/tools
POST /api/agent-studio/validate                      {yaml_spec,require_tool_version:true}
POST /api/agent-studio/agents                        {slug,name,description?}
POST /api/agent-studio/agents/:id/versions            {yaml_spec}
POST /api/agent-studio/agents/:id/versions/:v/publish {}
POST /api/agent-jobs {agent_version_id,idempotency_key,document_id,inputs:{file:{asset_id}}}
GET  /api/agent-jobs/:jobId                          -> {job}
GET  /api/agent-jobs/:jobId/result                   -> {result}
```

Inputs use authorized CMS asset/PI IDs,not supplied bucket/key/version credentials. Same intent/version/manifest deduplicates;conflicting reuse409. Honor pinned spec/input/tool metadata/model/prompt revisions;never re-resolve current aliases during retries.

Workflow approval is separate from business import. Claims require matching result_sha256,result_path when nested,exact confirm_count and reviewed items;preserve claim_id as client_id,no submit:true,all drafts. PI import requires result identity/count/PI scope,original source_indices and reviewed fields;append-only/duplicate-safe,never overwrite sections. Backend locks/revalidates/rejects replay. WAITING_APPROVAL and unmaterialized artifact-only results cannot import.

## 6. D01?D07 decisions

| Decision | Current implementation/preparation | Remaining approval/evidence |
|---|---|---|
|D01|Narrow proposed tenant resolver/discovery,restricted prototype;manual isolated install/rollback review SQL.|Principle agreement only;DBA/security approval,actual LOGIN/ACL tests,Worker adoption. Not installed.|
|D02|Default-off actual VersionId/read/SHA/size,row checks,unique new PI keys.|Exact fields/producer/reader and storage retention/IAM approval;real storage tests.|
|D03|v2 unchanged;generic preview/artifact support.|v3 reportedly233passed/44DBskipped/0failure with fixes resolved;final source/schema/registration/coordinate evidence needed.|
|D04|Proposed strict JCS helper/shared golden vectors;binary separate;no persisted hash switch.|Python parity,algorithm adoption,rich manifest/materialization. Proposed1MiB threshold is not active.|
|D05|Existing CMS pins,leases/fencing_token,step constraints preserved.|Actual claim/heartbeat/checkpoint recovery/stale-write/result-outbox atomicity/crash proof.|
|D06|Eligible approved decision/password/one resume and replay guards.|Business rejection/expiry policy and actual pause/resume;human_approval stays gated.|
|D07|Pending cancel and auditable active request;honest UI.|Cooperative Worker confirmation,fenced completion race/side-effect policy.|

Detailed decisions/approval implications remain in latest CMS_AGENT_SHARED_CONTRACT_DECISIONS.md;section3 here supplies the newer reported D03 status.

## 7. D01 exact Worker interface

```sql
SELECT agent.resolve_worker_request_proposed($1::uuid,$2::uuid,$3::text);
-- event_id,job_id,start|resume -> integer tenant or NULL
BEGIN;
SELECT set_config('app.current_tenant_id',$1::text,true);
-- Re-read exact event/job/pins/state,durably deduplicate,claim under live lease/fence.
COMMIT;
SELECT tenant_id FROM agent.worker_scan_tenants_proposed('recovery',$1::integer,$2::integer);
SELECT tenant_id FROM agent.worker_scan_tenants_proposed('responses',$1::integer,$2::integer);
```

Scan arguments are after-tenant cursor and limit1..200;restart0 each sweep. Matching duplicate/send-before-mark events can resolve;lookup is not claim/dedup/execution authority. Wrong event/job/type/queue/payload fails or returnsNULL;never guess tenant. NULL requires approved retain/reject handling. Recheck scope/state/pins and durable dedup inside Worker transactions before execution/acknowledgement.

Review backend/proposals/agent-worker-access/{tenant_resolver.PROPOSED.sql,tenant_resolver.INTEGRATION_REVIEW.sql,tenant_resolver.ROLLBACK_REVIEW.sql,DBA_APPROVAL_REQUEST.md}. Dedicated owner is NOLOGIN/NOSUPERUSER/NOBYPASSRLS/NOINHERIT with metadata-column grants and owner-only policies. Fixed pg_catalog search_path,PUBLIC execute revoked,no business access or Worker membership;FORCE RLS stays. Manual isolated install/rollback needs explicit DBA marker and approval,not automatic migration. Prototype DDL was rolled back.

**Trust limitation:** global trusted Worker credentials plus a user-settable tenant GUC do not independently protect against a compromised Worker deliberately choosing another tenant. DBA/security must approve this model or separately require stronger credential isolation. Never claim resolver=hostile-worker isolation,disable FORCE RLS or grant BYPASSRLS.

## 8. D02 exact source version fields and mapping

AGENT_PIN_S3_VERSIONS defaultsfalse. After contract/reader/retention acceptance,true adds references[].storage.s3_version_id,sha256,size_bytes beside existing trusted bucket/region/object_key. size_bytes supersedes older unactivated content_length prose. Version mode implies hashing independently of the older SHA-only flag. DocumentRef.version_id remains CMS revision,NOT AWS VersionId.

Synthetic shape,not caller-supplied submission metadata:

```json
{
  "document_ref":{"document_id":"45","object_key":"approved-prefix/1/45/123.pdf","version_id":"7","sha256":"<verified-lowercase64hex>"},
  "reference_storage":{"bucket":"<existing-source-bucket>","region":"<approved-region>","object_key":"approved-prefix/1/45/123.pdf","s3_version_id":"<actual-AWS-VersionId>","sha256":"<same-verified-lowercase64hex>","size_bytes":12345}
}
```

Map storage.s3_version_id explicitly to your internal aws_version_id. Historical C07 from_cms_manifest does NOT map it. Do not apply that parser unchanged or reinterpret CMS version_id. Worker GET must request the exact AWS VersionId,verify returned ID,actual size and SHA before parsing,on retries and recovery. Missing/mismatched bytes fail,never latest fallback. ETag is not SHA-256.

CMS existing S3 driver HEAD/GET has30-second abort signals;bounded128MiB streaming and row revalidation detect replacements during capture. New PI keys include UUID suffix;old paths remain readable. A later replacement can legitimately leave a job on its older snapshot;this is not cross-store serializable commit protection. Existing deletion/lifecycle means unique keys alone do not guarantee retention. Approve noncurrent-version availability/delete restrictions for job/retry/audit lifetime and actual IAM/KMS in the same existing storage. Nonversioned stores fail closed;no unapproved snapshot fallback/new bucket. See STORAGE_APPROVAL_REQUEST.md.

## 9. Canonical JSON golden vectors

Use backend/integration-fixtures/shared-contracts/result-checksum-v1-vectors.json,CHECKSUM_VECTOR_README.md and canonicalResultHash.ts. Proposed algorithm jcs-rfc8785-sha256-v1 hashes RFC8785 JCS UTF-8(no BOM) of UNREDACTED result_payload. UTF-16 key ordering,ECMAScript binary64 numbers,no Unicode normalization. Python json.dumps(sort_keys=True) alone is insufficient. Reject nonfinite/non-JSON/lone-surrogate/accessor/cyclic values;raw duplicate-key validation belongs to the parser.

Python must reproduce canonical_json,utf8_hex and sha256 for all supplied Unicode/key/array/number/nested/empty vectors. Binary vector hashes exact artifact bytes separately. CMS vector tests passed;Python parity remains pending. Existing spec/result/import hashes were not switched. Never hash redacted UI output as authoritative;artifact-only business import remains blocked until materialization/validation is accepted.

## 10. Worker readiness receipt and startup

Exact pending example below is diagnostic,not operational config/new Worker env names. Replace from ACTUAL aligned configuration/evidence;do not toggle flags merely to pass:

```json
{
  "schema_version": 1,
  "database": {"host":"127.0.0.1","port":5432,"name":"cms_agent_cms_integration_test","role":"REPLACE_WITH_DBA_APPROVED_WORKER_LOGIN","server_major":null},
  "queues":{"requests_url":"https://sqs.example.invalid/account/requests","responses_url":"https://sqs.example.invalid/account/responses","region":"REPLACE_WITH_APPROVED_REGION"},
  "artifacts":{"bucket":"REPLACE_WITH_EXISTING_ARTIFACT_BUCKET","region":"REPLACE_WITH_APPROVED_REGION","prefix":"agent-artifacts/"},
  "source":{"bucket":"REPLACE_WITH_EXISTING_SOURCE_BUCKET","region":"REPLACE_WITH_APPROVED_REGION","prefixes":["REPLACE_WITH_TRUSTED_TENANT_PREFIX/"]},
  "tools":[],
  "pin_s3_versions":false,
  "approvals":{"resolver":{"approved":false,"evidence":""},"source_contract":{"approved":false,"evidence":""},"retention":{"approved":false,"evidence":""}},
  "worker":{"revision":"REPLACE_WITH_ACTUAL_DELIVERED_REVISION","canonical_workflow":false,"rls_store":false,"fenced_checkpoints":false,"response_outbox":false,"versioned_source_reads":false}
}
```

Deliver actual runtime/lockfile,revision,startup/health/drain/shutdown commands,env names and log locations. No Python REST server or invented module entrypoint is required. Receipt must match actual DB/queue/storage/tool identities and capabilities. No passwords,credentialed DSNs,cookies/private documents. Approval references need real DBA/storage evidence;booleans cannot grant approval.

CMS preflight reads existing config and can probe loopback isolated DB read-only. Unknown/secret-bearing keys,placeholders,mismatches and pending approvals fail. Offline receipt passing does not prove freshness,live IAM,actual role ACLs,human approval or execution. Check actual restricted LOGIN/membership/server/catalog separately. One shared isolated DB,distinct CMS/Worker identities,same queue directions/regions and source/artifact scopes are mandatory. Source settings remain trusted tenant storage configuration.

## 11. Remaining Pursotham responsibilities and required deliverables

1. Current aligned Worker/Engine/store source/revision or reviewable package,runtime/lockfile/env/start/health/drain/log instructions. Reuse completed modules;do not overwrite newer integrated Worker work.
2. Six exact CMS relative paths,baseline/current contents and SHA-256,current migration ledger and complete compatibility/store assessment. Reconcile overlaps before integrating.
3. Adopt approved D01/scoped transactions/durable dedup/recovery discovery. Demonstrate authoritative lease/heartbeat/fencing/checkpoint/stale-write/result+done-outbox atomicity under CMS schema,including crashes/redelivery/recovery.
4. Adopt approved D02 reader/manifest mapping,exact version/hash/size/retry behavior. Supply actual registry metadata/readiness receipt and Python golden-vector parity.
5. Final v3 source,actual registration version,input/config/output schemas,normalized+rich samples/provenance/coordinates,sanitized233-pass44-skipped acceptance evidence and resolved reading-order/rotation samples. Register separately;v2 first.
6. Remaining tools and configurable multi-tool workflows,full PI/Harvest multi-asset/document+brand metadata/evidence/safety provenance and model/prompt inputs. No hardcoded workflows or automatic imports.
7. Owner workspace/Agents/Designer/canvas/visual+YAML editors,route/menu/i18n/notification alias. Mount delivered Jobs/Approvals in one workspace using existing CMS providers.
8. Actual pause/resume,cooperative cancellation/recovery after D06/D07 policy;artifact materialization,retention and source highlighting agreement. Unsupported actions remain gated.
9. Real single-/multi-tool end-to-end evidence,authorized cloud/Claude runs,targetPG/full CI and SME/business acceptance. Supply IDs/pins/fence/outbox traces and sanitized results,not simulated screenshots alone.

## 12. Remaining Triveni responsibilities

No additional independently executable implementation is asserted unfinished by this delivery. When owner evidence/approvals arrive:reconcile actual CMS conflicts,review accepted shared-field/API/UI boundaries,assist DBA/storage requests and rerun only affected checks on confirmed target runtime. Participate in actual job/finalization/approval/import/security/legacy acceptance,review Python vector evidence and maintain accurate handoffs. Legacy feature activation requires explicit joint business approval. The agreed CMS maintainer may handle these dependent responsibilities while Triveni is unavailable;this does not authorize replacing the owner's Worker or changing policies unilaterally.

## 13. Actual application integration sequence

Use latest CMS_AGENT_INTEGRATION_EXECUTION_PLAN.md for full commands/owners/checkpoints/rollback and CMS_AGENT_INTEGRATION_PREFLIGHT.md immediately before startup. Actual evidence:local Node26.13.1/pnpm11.16.0;CI Node24/PG16;Compose PG15;only local PG19 installed,Docker engine unavailable. Foundation Python>=3.11,historical Worker3.12+;owner must confirm current runtime.

1. Compare owner files with baseline/three source layers;review combined migration ledger/dependencies. Never blindly overwrite newer CMS/Worker files.
2. From CMS root,`pnpm install --frozen-lockfile`. Prepare existing Worker from supplied lock/instructions;no new service required.
3. DBA confirms PG15/16 and provisions empty isolated databases plus distinct restricted Worker LOGIN. Set BOTH DATABASE_URL and WOCKHARDT_TEST_URL privately to each approved target cms_agent_cms_fresh_test or cms_agent_cms_upgrade_test,NODE_ENV=test. From backend,`node --import tsx/esm scripts/verifyCmsIntegrationMigrations.mts --expected-major 16` (15 only if confirmed). Major guard runs before migrations;empty-ledger guard refuses existing DBs. Current local19 databases are already populated;do not reset or reuse them as target proof. Checks use the real CMS runner for fresh/upgrade/repeat,13 tables/extensions/constraints/immutability/FORCE RLS/restricted role;behavioral regressions supplement structural checks.
4. On one shared isolated integration DB,review ledger then run `pnpm --dir backend migrate` from root. DBA reviews existing restricted provisioning script and explicitly approves/manual-installs D01 after checking grants. Storage owner approves and verifies D02;Worker mapping/read policy accepted before flagtrue. No privileged startup SQL.
5. Privately inject actual CMS and Worker config,then export real receipts. From backend,operator path variables refer to existing private inputs/new output files;WorkerLogin is actual approved LOGIN,not postgres or NOLOGIN template:

```powershell
node --import tsx/esm scripts/agentIntegrationPreflight.mts --export-cms $CmsReceipt --source-context $SourceReceipt --approvals $ApprovalReceipt --probe-local-db --database cms_agent_cms_integration_test --worker-role $WorkerLogin
node --import tsx/esm scripts/agentIntegrationPreflight.mts --cms $CmsReceipt --worker $WorkerReceipt --database cms_agent_cms_integration_test --postgres-major 16 --output $PassingPreflight
```

Exit2=blocked;exit0=offline checks pass subject to actual evidence. Export/output refuse overwrite;DB probe is loopback/isolated/read-only. Current examples fail deliberately;do not bypass checks. Source context is trusted bucket/region/prefixes;approval receipt references actual resolver/source-contract/retention decisions.

6. Backend terminal:explicitly choose PORT3000 to match existing frontend proxy;inject approved DATABASE_URL/session/runtime settings,then `pnpm --dir backend build` and `pnpm --dir backend start`. Avoid backend Unix-export dev script in PowerShell. SEPARATE frontend terminal:set PORT5173,BASE_PATH=/,VITE_API_TARGET=http://127.0.0.1:3000;run `pnpm --dir frontend dev`. Do not inherit backend PORT. GET `/api/healthz` proves HTTP only;authenticate normally and check `/api/auth/me` plus live tool catalog.
7. Start ACTUAL aligned Worker with owner-provided command after DB/contract/preflight approval. Its entrypoint/env/health/drain are currently missing;there is no substitute Worker. Verify actual scoped store/heartbeats and queue/storage identities.
8. Register/compare exact pdf_extract@2.0.0 metadata,validate smoke YAML,select/create a matching authorized agent,save/publish. Helper does not create agents. Inject an existing valid local CMS session cookie privately through helper-only CMS_INTEGRATION_SESSION_COOKIE,never cookie values in arguments/reports. From backend:

```powershell
# Default:metadata/schema validation only.
node --import tsx/esm scripts/cmsAgentAcceptance.mts --base-url http://127.0.0.1:3000 --workflow integration-fixtures/pdf-reader-smoke.yaml
# Explicit manager save/publish an existing agent;record returned revision UUID.
node --import tsx/esm scripts/cmsAgentAcceptance.mts --base-url http://127.0.0.1:3000 --workflow integration-fixtures/pdf-reader-smoke.yaml --agent-id $AgentId --publish
# Actual authorized records,stable intentional key,passing real preflight.
node --import tsx/esm scripts/cmsAgentAcceptance.mts --base-url http://127.0.0.1:3000 --workflow integration-fixtures/pdf-reader-smoke.yaml --agent-id $AgentId --published-version $PublishedVersion --asset-id $AssetId --document-id $DocumentId --intent-key $IntentKey --preflight $PassingPreflight --execute
# Timeout:read SAME job;do not submit a replacement run.
node --import tsx/esm scripts/cmsAgentAcceptance.mts --base-url http://127.0.0.1:3000 --job-id $JobId
```

9. Observe CMS authorized PDF/source freeze -> job+request outbox -> UUIDstart -> actual Worker resolve/claim/pinned workflow -> registered Reader -> steps/result+durable done outbox -> response -> CMS finalization -> actual result preview/download. Record job/event/result IDs,source/spec/tool pins,lease/fence/timestamps. Helper never retries POST,cancels or imports. Investigate ambiguous submission by stable intent/job before any deliberate retry. It has only controlled HTTP tests,not actual service execution proof.
10. Separately accept/register v3,then representative PI multi-tool extraction,full multi-asset Harvest,configurable workflow/Designer/workspace,approval/resume,cancellation/recovery,cloud/Claude/full CI/business acceptance. PI remains reviewed append-only;claims remain reviewed drafts. Legacy paths stay active until approved replacement.

Frontend mounting contract:latest CMS_AGENT_FRONTEND_HANDOFF.md. Existing provider/auth/capability scope;JobsPanel,ApprovalsPanel and ReviewImportPanel exports. Query state `/app/agent-studio?tab=jobs&job=<uuid>&panel=steps|logs|results` or `?tab=approvals&task=<uuid>`. Owner redirects existing `/app/agent-studio/jobs/:id` notification to that ONE workspace. No separate Jobs page. Clear/remount scoped queries on tenant/user change;server remains authority.

## 14. Test evidence and limits

| Stage | Recorded results | Scope |
|---|---|---|
|Foundation/tools|89 passing|Historical;not rerun now.|
|Affected backend|121 passing|Historical,may overlap later regressions.|
|C07|42 passing|Controlled historical-source adapters.|
|Final independent scope|43 passing|Historical access/panel/import tests.|
|CMS integration preparation|76 passing plus separate overlapping browser repeats|Prior stage,PG19/fixtures/typechecks/builds.|
|Latest blocker resolution|79 passing executions:49 focused+1 resolver+6 lifecycle+23 PI/storage|Executed before packaging,some cases historical overlaps;not79 new cases.|
|Latest checks|Backend/tooling typechecks and backend production build exit0|Existing logs;no rebuild while packaging.|
|Pursotham Reader v3|Reported233 passed,44 DB skipped,zero failures|Owner report;final source/schemas/evidence pending.|

Do not sum these rows into a unique coverage count. Controlled storage/HTTP/queues and simulated Worker records prove CMS boundaries;resolver prototype DDL was rolled back. Historical screenshots show fixture-driven panels,not complete live workspace;conceptual mockups remain distinct. No actual Worker,cloud/Claude,targetPG15/16 pass,live retention/IAM or release readiness is proven. Target16 guard correctly refused local19 before migration. Current local probe shows13 tables/no resolver/no approved integration LOGIN;placeholder Worker/source receipts produce BLOCKED.

Packaging checks verify CRC,manifest sizes/hashes,latest coverage/interfaces,exclusions and unchanged earlier archives,not application behavior. Local machine-readable packaging verification is reports/handoff-v2/verification.json,outside the outer ZIP to preserve exactly4 top-level entries.

## 15. Approvals and missing evidence

Approvals:DBA/security D01 owner/grants/default ACLs/trust model/manual install;storage/security D02 fields/producer/versioning/GetObjectVersion/KMS/noncurrent retention/lifecycle/deletion controls;shared D04 algorithm/artifact materialization;business/SME D06/D07 and eventual activation. Readiness booleans do not substitute for approval. Live AWS/Claude or paid calls require separate authorization.

Missing owner delivery:aligned Worker/runtime/start/env/health/drain/logs;actual registry/readiness/store/fence/checkpoint/result-outbox evidence;v3 final source/schema/metadata/samples/233-pass44-skipped acceptance evidence;Python vectors;six exact CMS paths/baseline/current files/hashes,current ledger/assessment;approved targetPG/cloud/storage environment;policy/coordinate/materialization acceptance. None was fabricated.

Master records unavailable reference `ORIGINAL_CMS_AGENT_INTEGRATION_ANALYSIS.md`. Previously named `CMS_AGENT_FINAL_COMPATIBILITY_AND_INTEGRATION_PLAN.md` is not present at the current integration root;no substitute file with that title was invented. Available original plans,Learning Guide v3,revised split and historical contracts remain in master. No required latest manifest-listed source or requested source package is missing.

## 16. Configuration,safety and rollback

Latest CMS_AGENT_CONFIGURATION_EXAMPLE.md,DEPLOYMENT_READINESS,INTEGRATION_EXECUTION_PLAN and INTEGRATION_PREFLIGHT are included. CMS uses DATABASE_URL,SESSION_SECRET,PORT;AGENT_REQUESTS_QUEUE_URL/AGENT_RESPONSES_QUEUE_URL;AGENT_SQS_REGION with AWS_REGION fallback;AGENT_DISPATCHER_POLL_MS/AGENT_CONSUMER_POLL_MS;AGENT_ARTIFACTS_S3_BUCKET/PREFIX;default-off AGENT_VERIFY_SOURCE_SHA256/AGENT_PIN_S3_VERSIONS. Source config remains tenant settings. Worker names must come from its owner. Artifact region currently follows queue/AWS region;align initial run or review change. Missing/malformed/identical queues disable runtime,not successful integration.

Use separate scoped CMS/Worker DB/AWS identities,approved queue directions and tenant/job storage prefixes. No credentials in SQS/receipts/docs. Keep source/backend guards active. Signed artifact link expiry/path authorization is enforced;presigning alone does not prove remote existence. Intentional project reference PDFs/DOCX are not private business input. Synthetic fixture passwords are test data,not operational credentials.

No Git/push,protected-source edit,productionDB/live AWS/Claude,privileged installation,lifecycle/feature activation or implementation occurred during packaging. No env/cookies/private business PDFs/dumps/dependency directories/caches/build outputs. Preserve newer owner/frozen work. No automatic imports or silent synchronous fallback on failed agent execution. human_approval/rejection/expiry/artifact-only imports remain gated;legacy synchronous PI/Harvest remains active.

Rollback:stop new submissions;drain/preserve request/result/outbox/checkpoints/audit/source versions;stop Worker by supported graceful command,then CMS/frontend and dedicated test DB after disconnect. Logs are existing stdout/stderr or owner-supplied location,without raw secrets/documents. Do not purge shared queues/delete versions/drop DBs to clear failure. Cleanup only exact confirmed isolated resources with owner approval.

D01 rollback is narrow separately approved review SQL after stop/drain;no CASCADE/DROP OWNED/RLS removal/base grant reset. Disabling pinning for NEW jobs does not allow queued jobs to ignore pins. Preserve published revisions/results/old PI paths;no bulk rename/delete. Application rollback uses reconciled known hashes and affected checks,not overwriting newer owner files with an old handoff. Full release/legacy activation remains joint business acceptance.
