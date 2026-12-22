from pathlib import Path
import os,sys,json,hashlib,zipfile,re,collections
sys.stdout.reconfigure(encoding='utf-8',errors='replace')
H=Path(r'C:\Users\Chinthala Triveni');R=H/'Desktop/CMS_Agent_Backend_Integration';O=H/'Desktop/CMS - ORIGINAL';F=H/'CMS_Agent_Reusable_Tools/CMS_Agent_Integration_Local';E=R/'reports/master-handoff';D=H/'Downloads';C=R/'c07_adapter_preparation'
OUT=R/'CMS_AGENT_TRIVENI_MASTER_HANDOFF.zip';assert not OUT.exists()
P={};M={};INPUTS={};SAN=[];MISSING=[]
SKIP={'.git','node_modules','.venv','venv','__pycache__','.cache','.pytest_cache','.ruff_cache','dist','panel-build','.mypy_cache'}
BAD={'.pyc','.pyo','.db','.sqlite','.sqlite3','.dump','.zip','.exe','.dll'}
def sha(b):return hashlib.sha256(b).hexdigest()
def walk(root):
 for d,dirs,names in os.walk(root):
  dirs[:]=sorted(x for x in dirs if x not in SKIP and not (Path(d)/x).is_symlink())
  for n in sorted(names):
   p=Path(d)/n
   if p.is_symlink() or n.startswith('.env') or 'cookie' in n.lower() or p.suffix.lower() in BAD:continue
   yield p

def put(k,b,src='generated packaging documentation',t='byte-exact copy'):
 assert k not in P,k
 P[k]=b;M[k]={'origin':src,'bytes':len(b),'sha256':sha(b),'treatment':t}
def doc(k,s):put(k,s.encode('utf-8'),t='generated documentation')
def jd(k,v):doc(k,json.dumps(v,indent=2,ensure_ascii=False)+'\n')
def add(p,k,safe=False):
 b=p.read_bytes();INPUTS[str(p)]=sha(b);data=b
 if safe:
  s=b.decode('utf-16' if b[:2] in (b'\xff\xfe',b'\xfe\xff') else 'utf-8-sig',errors='replace');s=re.sub(r'\x1b\[[0-9;]*m','',s)
  s=re.sub(r'(postgres(?:ql)?://)[^\s/@]+@',r'\1[REDACTED_USERINFO]@',s)
  s=re.sub(r'(?i)Bearer\s+[A-Za-z0-9._~-]{20,}','Bearer [REDACTED]',s)
  s=re.sub(r'(?i)([?&](?:X-Amz-Signature|X-Amz-Credential|token|session)=)[^\s&"<>]+',r'\1[REDACTED]',s)
  s=re.sub(r'[A-Za-z0-9_.+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})',lambda m:m.group(0) if m.group(1).lower() in {'example.com','example.invalid'} else '[REDACTED_EMAIL]',s)
  data=s.encode('utf-8')
  if data!=b:SAN.append({'path':k,'source_sha256':sha(b),'packaged_sha256':sha(data)})
 put(k,data,str(p),'sanitized UTF-8 documentation/evidence' if safe else 'byte-exact copy')
def tree(root,k):
 for p in walk(root):add(p,k+'/'+p.relative_to(root).as_posix())
for n in ['CMS_Agent_Studio_Plan.pdf','CMS_Agent_Studio_Learning_Guide_v3.pdf','CMS_Agent_Studio_Revised_Work_Split.docx','CMS_Agent_Studio_Complete_Implementation_Plan.docx','CMS_Agent_Studio_Parallel_Implementation_Plan.docx']:
 if (D/n).exists():add(D/n,'01_PROJECT_REFERENCE/'+n)
 else:MISSING.append(n)
add(H/'Desktop/CMS_AGENT_BACKEND_IMPLEMENTATION_PROMPT.md','01_PROJECT_REFERENCE/CMS_AGENT_BACKEND_IMPLEMENTATION_PROMPT.md',True)
found=False
for root in [D,H/'Documents',H/'Desktop',H/'CMS_Agent_Reusable_Tools']:
 for p in walk(root):
  if p.name=='ORIGINAL_CMS_AGENT_INTEGRATION_ANALYSIS.md':add(p,'01_PROJECT_REFERENCE/'+p.name,True);found=True;break
 if found:break
if not found:MISSING.append('ORIGINAL_CMS_AGENT_INTEGRATION_ANALYSIS.md')
for sub in ['foundation','fixtures','integration_tests']:tree(F/sub,'02_SHARED_FOUNDATION/'+sub)
add(F/'pyproject.toml','02_SHARED_FOUNDATION/pyproject.toml')
tree(F/'tools','03_REUSABLE_TOOLS/tools');add(F/'handoff/all_12_tools_catalog.json','03_REUSABLE_TOOLS/all_12_tools_catalog.json')
TOOLS=['pdf_extract','pi_section_extract','chunker','llm_task','source_verifier','claim_finder','evidence_evaluator','duplicate_check','coverage_validator','safety_check','human_approval','output_formatter']
for n in TOOLS:
 for s in ['tool.py','schemas/input.schema.json','schemas/output.schema.json','schemas/config.schema.json']:assert '03_REUSABLE_TOOLS/tools/'+n+'/'+s in P
for p in (F/'manual_testing').glob('*.md'):add(p,'03_REUSABLE_TOOLS/manual_testing/'+p.name,True)
for sub in ['configs','expected','inputs']:
 for p in walk(F/'manual_testing'/sub):
  if not p.name.startswith(('real_','cross_tool_promo_pdf')):add(p,'03_REUSABLE_TOOLS/manual_testing/'+sub+'/'+p.name)
add(F/'manual_testing/manual_tool_runner.py','03_REUSABLE_TOOLS/manual_testing/manual_tool_runner.py')
changes=[]
def compare(p):
 rel=p.relative_to(R).as_posix();q=O/rel;old=sha(q.read_bytes()) if q.is_file() else None
 if q.is_file():INPUTS[str(q)]=old
 current=sha(p.read_bytes())
 if current!=old:changes.append({'relative_path':rel,'change':'modified' if old else 'added','baseline_sha256':old,'current_sha256':current})
for sub in ['backend/src','backend/tests','backend/scripts','frontend/src']:
 for p in walk(R/sub):compare(p)
for rel in ['backend/package.json','backend/build.mjs','backend/tsconfig.json','package.json','pnpm-lock.yaml','pnpm-workspace.yaml','frontend/package.json','frontend/vite.config.ts']:
 if (R/rel).exists():compare(R/rel)
for p in walk(R/'scripts'):
 if 'agent' in p.name.lower():compare(p)
for c in changes:
 rel=c['relative_path'];section='04_DATABASE' if rel.startswith(('backend/src/db/pg-migrations/','backend/src/db/pg-privileged/','backend/src/assets/agent-studio/')) else '07_CMS_FRONTEND' if rel.startswith('frontend/') else '05_CMS_BACKEND'
 c['package_path']=section+'/'+rel;add(R/rel,c['package_path'])
support=['backend/tests/helpers/pgTestDb.ts','backend/tests/storageConfig.test.ts','backend/tests/audit-log-unit.test.ts','backend/tests/audit-tamper.test.ts','backend/tests/adminAccountAudit.test.ts','backend/tests/piSectionsFromPdfRoute.test.ts','backend/tests/piSectionSplitter.test.ts','backend/tests/pg-migrations.test.ts']
for rel in support:
 if not any(c['relative_path']==rel for c in changes):add(R/rel,'05_CMS_BACKEND/'+rel)
for rel in ['package.json','pnpm-workspace.yaml','tsconfig.base.json','tsconfig.json','frontend/package.json','frontend/tsconfig.json','frontend/vite.config.ts','backend/build.mjs','backend/tsconfig.json']:
 if not any(c['relative_path']==rel for c in changes):add(R/rel,'05_CMS_BACKEND/integration_context/'+rel)
tree(F/'seed','04_DATABASE/python_seed_reference/seed')
for p in walk(C):
 if p.relative_to(C).parts[0]!='evidence':add(p,'06_SQS_S3_ADAPTERS/'+p.relative_to(C).as_posix())
tree(R/'scratchpad/triveni-ui-harness','07_CMS_FRONTEND/scratchpad/triveni-ui-harness')
for n in ['PURSOTHAM_INTEGRATION_CONTRACT.md','sqs_message_examples.json']:add(F/'handoff'/n,'09_INTEGRATION_CONTRACTS/'+n,n.endswith('.md'))
for n in ['CMS_AGENT_BACKEND_API_HANDOFF.md','CMS_AGENT_FRONTEND_HANDOFF.md']:add(R/n,'09_INTEGRATION_CONTRACTS/'+n,True)
add(R/'CMS_AGENT_STUDIO_FRONTEND_ANALYSIS.md','08_UI_DESIGN/CMS_AGENT_STUDIO_FRONTEND_ANALYSIS.md',True)
add(D/'Sciagen CMS Agent Studio Designer-2.png','08_UI_DESIGN/conceptual_mockups/Sciagen CMS Agent Studio Designer-2.png')
for p in (R/'reports/triveni-final').glob('*.png'):add(p,'08_UI_DESIGN/browser_verified/'+p.name)
for n in ['CMS_AGENT_FOUNDATION_AND_TOOLS_FINAL_REPORT.md','CMS_AGENT_INDEPENDENT_ACCEPTANCE_REPORT.md']:add(F/n,'10_TEST_EVIDENCE/01_foundation_tools/'+n,True)
for n in ['package_verification.json','protection_verification.json']:add(F/'reports'/n,'10_TEST_EVIDENCE/01_foundation_tools/'+n,True)
for n,stage in [('CMS_AGENT_BACKEND_IMPLEMENTATION_REPORT.md','02_cms_backend'),('CMS_AGENT_C07_ADAPTER_REPORT.md','03_c07'),('CMS_AGENT_TRIVENI_FINAL_IMPLEMENTATION_REPORT.md','04_final_independent')]:add(R/n,'10_TEST_EVIDENCE/'+stage+'/'+n,True)
for n in ['final-targeted-tests.log','actual-migration-runner.log','build.log','typecheck.log','build-verification.json','source-protection.json','shared-asset-parity.json','final-process-inventory.json']:add(R/'reports/agent-backend-recovery'/n,'10_TEST_EVIDENCE/02_cms_backend/'+n,True)
for n in ['adapter-tests.log','lint.log','format.log','runtime.txt','provenance.json','source-protection.json','delivery-verification.json','frontend-comparison.json']:add(C/'evidence'/n,'10_TEST_EVIDENCE/03_c07/'+n,True)
for n in ['backend-tests.log','backend-lifecycle-regression.log','frontend-contract-tests.log','browser-tests.log','backend-typecheck.log','backend-build.log','frontend-typecheck.log','frontend-build.log','panel-build.log','test-database.json','source-protection.json','preserved-integration-files.json','package-verification.json']:add(R/'reports/triveni-final'/n,'10_TEST_EVIDENCE/04_final_independent/'+n,True)
frozen=[];parity=[]
for folder in [H/'CMS_Agent_Reusable_Tools/packages',F/'packages',R]:
 for p in folder.glob('*.zip'):
  if folder==R and p.name not in {'C07_ADAPTER_HANDOFF.zip','CMS_AGENT_TRIVENI_REMAINING_WORK_HANDOFF.zip'}:continue
  data=p.read_bytes();INPUTS[str(p)]=sha(data)
  with zipfile.ZipFile(p) as z:assert z.testzip() is None;count=len(z.namelist())
  frozen.append({'filename':p.name,'origin':str(p),'bytes':len(data),'sha256':sha(data),'entries':count,'nested_copy_included':False})
for name in ['CMS_AGENT_SHARED_FOUNDATION.zip','CMS_AGENT_TOOL_CATALOG.zip','PURSOTHAM_IMPLEMENTATION_HANDOFF.zip']:
 with zipfile.ZipFile(F/'packages'/name) as z:
  for n in z.namelist():
   if not n.endswith('/'):assert (F/n).is_file() and sha((F/n).read_bytes())==sha(z.read(n)),n
  parity.append({'archive':name,'matching_files':len(z.namelist()),'mismatches':0})
jd('00_START_HERE/Frozen_Package_Inventory.json',{'packages':frozen,'source_parity':parity,'policy':'Original ZIPs preserved; one canonical expanded implementation is supplied, not duplicate nested implementations or obsolete standalone SQL.'})
jd('05_CMS_BACKEND/Cumulative_Change_Manifest.json',{'original_root':str(O),'latest_root':str(R),'method':'Read-only actual byte/SHA-256 comparison, no Git; cumulative Antigravity plus all Codex backend/frontend changes.','changes':changes,'unchanged_test_support':support,'note':'Each package_path maps to original relative_path. Database is stored once in 04; frontend once in 07.'})
jd('05_CMS_BACKEND/Protected_Backend_Baseline_SHA256.json',{'scope':'protected original backend/src hash-only reference','files':[{'path':p.relative_to(O).as_posix(),'sha256':sha(p.read_bytes())} for p in walk(O/'backend/src')]})
doc('00_START_HERE/README.md','''# Triveni master handoff - start here

Read Implementation_Status.md, Integration_Order.md, Remaining_Blockers.md and 09_INTEGRATION_CONTRACTS/Precedence.md, then the current backend/frontend handoffs. This package consolidates foundation through final CMS panels, including recovered Antigravity backend work. Packaging/documentation only: no implementation restart or regression rerun.

01 references; 02 shared foundation; 03 twelve tool candidates; 04 current integrated database; 05 cumulative CMS backend; 06 historical-source C07 preparation; 07 native frontend panels/harness; 08 conceptual/verified UI; 09 current contracts; 10 historical evidence.

Use the existing CMS React/Node app and existing Python worker/engine. Compare owner files before integrating; never blindly overwrite. Remove section prefixes to recover original source paths. Restore 02 foundation/fixtures/pyproject and 03 tools beside each other in the same Python integration root. Database files are stored once in 04 and mapped by the cumulative manifest. No separate application/engine/registry is introduced.

Twelve candidates, ELEVEN executable production tools; human_approval remains gated. Canonical success COMPLETED, legacy DONE compatible. SQS start/resume/done; CMS creates/finalizes, Python persists authoritative execution results, CMS explicitly confirms business import. Legacy PI/Harvest stays active until joint acceptance.

Frozen original packages remain unchanged. Expanded canonical source plus frozen ZIP hash inventory avoids duplicate implementation versions and old standalone196/197 SQL. C07 upstream originals are comparison-only. CMS runtime schema/seed copies are intentional byte-equal deployment assets.

Master_Manifest.json hashes every other payload file; it cannot recursively hash itself. The external ZIP SHA-256 covers it. No env/cookies/private business PDFs/dumps/dependencies/venvs/caches/build outputs are included. Named plan/guide PDFs are project references; test identifiers/passwords are synthetic fixtures.
''')
doc('00_START_HERE/Implementation_Status.md','''# Implementation status

Triveni independent scope is completed and locally verified; the entire Agent Studio is not production-ready.

- Shared schema/BaseTool/Registry/ToolContext/contracts/validation, fixtures and twelve tool candidates (eleven enabled).
- CMS database integration, registry/RLS/restricted role; management/version/publish/bind/catalog/model/prompt and AI draft APIs; job/pins/transactional outbox/publisher/response finalization; approval/confirmed draft and append-only imports; CMS reliability/audit/observability/runtime/shutdown.
- C07 source-based adapter preparation; owner bootstrap/worker composition remains pending.
- Trusted session capabilities and task-scoped approval-only review.
- Reusable native Jobs, Approvals and result/import panels. Pursotham retains workspace shell, Agents, Designer/canvas and navigation.

Historical stage evidence:89 foundation/tools,121 affected backend,42 C07,43 final independent. These may overlap; no tests were rerun now. Actual worker/cloud/Claude, target PG15/16/full release CI remain pending. Legacy synchronous PI/Harvest and human_approval gate remain.
''')
doc('00_START_HERE/Integration_Order.md','''# Integration order

1. Inspect current owner implementation/files/migration ledger/dependencies. Compare hashes and actual changes; historical268deb9/057c5392 are provenance, not verified tips. No blind overwrite.
2. Integrate02 shared foundation/canonical YAML contracts into existing Python root. Align run/invoke; no second engine.
3. Integrate03 tools with existing Registry/Workflow Engine and dependencies. Preserve exact names/versions; only eleven production tools, human_approval gated.
4. Align04 integrated migrations200/201/202 and separate DBA restricted-role provisioning. Resolve numbering/ledger collisions first. Never apply standalone196/197 alongside them.
5. Integrate05 cumulative CMS backend changes and04 runtime assets using the baseline/change manifest. Reconcile owner dependencies/pnpm lock. Existing auth/storage/audit/business services stay authoritative. Configure approved variable values outside the package.
6. Compare06 SQS/S3 patch/upstream/diff with latest worker; compose signatures into existing bootstrap, trusted scoped manifests/prefixes and bounded clients. Historical patches are not drop-in overwrites.
7. Complete existing worker claim/lease/heartbeat/fencing/checkpoints, one authoritative result and matching durable response outbox. Publish same UUID done; CMS finalizes/acks after durable processing. No worker REST service or duplicate CMS result.
8. Mount07 Jobs/Approvals inside the single /app/agent-studio workspace per09 frontend handoff. Preserve white sidebar, navy header, global search/theme/auth/client/provider. Owner handles Agents/Designer/canvas/nav/menu/i18n/notification alias.
9. Execute real standalone PDF extraction then configured PDF-to-PI multi-tool workflow via existing worker, first controlled adapters/isolated DB. Verify pins/results/permissions/recovery; no hardcoded sequence.
10. Perform authorized joint AWS SQS/S3/IAM, Claude, SME/business, deployment-target PG and full release CI. Verify explicit draft/append imports/rollback/replay. Keep synchronous legacy processing active until joint acceptance.

No test, production DB, cloud or paid AI execution is implied by archive extraction. Integrate progressively into existing code; do not replace newer owner files.
''')
doc('00_START_HERE/Remaining_Blockers.md','''# Remaining joint integration blockers

- Current owner-branch/worktree compatibility and final combined migration/dependency alignment; current remote tip unverified.
- Actual worker dynamic execution/tool invocation/checkpointing; real single/multi-tool runs.
- Worker lease/heartbeat/fencing/stale-write enforcement and recovery.
- Durable authoritative result plus matching response outbox, UUID done publication, CMS finalization/ack/redelivery.
- Live SQS/S3/IAM, queue/DLQ/redrive, prefix scopes and artifact signing/download.
- Immutable PI bytes: current object can be overwritten; CMS revision is not S3 VersionId. Agree actual VersionId/checksum/staging/retention/source authorization.
- Approval rejection/expiry and pause/resume policy; human_approval stays out of production catalog.
- Active cancellation consumption and worker confirmation; requested is not cancelled.
- Artifact-only result materialization before business import.
- Source highlighting/page/box coordinate agreement.
- Actual authorized Claude execution and SME evidence grades/model policy; mocks are not live verification.
- Deployment version confirmation and target PostgreSQL15/16 acceptance; retained local runtime evidence is PG19.
- Full final release CI/deployment/shutdown/recovery/monitoring/rollback.
- Owner workspace/Agents/Designer/canvas/navigation/menu/i18n and notification alias.
- Existing Harvest Claims/PI activation: legacy synchronous processing remains active until joint acceptance; no premature replacement.

Independent Triveni implementation is supplied; these gates require owner/cloud/SME/deployment joint work.
''')
doc('01_PROJECT_REFERENCE/README.md','''# References and precedence

The original plan, Learning Guide v3 and latest located revised work split are included. Revised_Work_Split labels the redistribution proposed for joint confirmation; final accepted user instructions/current handoffs establish the actual completed ownership. Complete/parallel plans are historical background and may show earlier allocations; do not reassign finished work or duplicate a worker.

Current architecture: CMS React -> Node APIs -> PostgreSQL job/outbox -> SQS -> existing Python worker/engine/tools -> PostgreSQL result/response outbox and S3 -> SQS -> CMS finalization/review/explicit import. No Python REST service, hardcoded workflow or separate UI.

Unavailable after local search: ORIGINAL_CMS_AGENT_INTEGRATION_ANALYSIS.md. No replacement fabricated. The required plan/guide/revised split and relevant architecture decisions are otherwise represented by existing documents and current contracts.
''')
doc('02_SHARED_FOUNDATION/README.md','''# Canonical shared foundation

Exact verified BaseTool,Registry,ToolContext,contracts,YAML schema/validation,schemas,reference fixtures,tests and pyproject dependencies. Frozen-source byte parity is in00/Frozen_Package_Inventory.json. Merge foundation/,fixtures/,integration_tests/,pyproject configuration and03 tools/ into ONE existing Python integration root. Do not create a new Registry/engine.

Existing claude_live_acceptance.py is an opt-in joint acceptance helper, not run during packaging and not authorization for paid calls. Sample workflows are configuration fixtures, not fixed production pipelines. Use04 integrated migrations, not old standalone migration reports.
''')
doc('03_REUSABLE_TOOLS/README.md','''# All twelve reusable candidates

Includes pdf_extract,pi_section_extract,chunker,llm_task,source_verifier,claim_finder,evidence_evaluator,duplicate_check,coverage_validator,safety_check,human_approval,output_formatter with available schemas/models,metadata/dependencies,examples and tests. Some tools have no individual README/requirements; shared02 pyproject/catalog/schema applies. No missing implementation was fabricated.

Only ELEVEN production-discoverable tools. human_approval@1.0.0 remains production_ready=false/integration_pending until worker pause/resume and rejection/expiry policy acceptance. all_12_tools_catalog is candidate inventory, not permission to activate. Merge tools/ beside02 foundation in existing owner root. Synthetic manual fixtures/guides included; real-document input files excluded.
''')
doc('04_DATABASE/README.md','''# Current integrated database deployment

Preserved canonical paths:backend/src/db/pg-migrations/200_agent_schema.sql ->201_agent_worker_permissions_and_pgtrgm.sql ->202_agent_integrity_hardening.sql. Also include db/pg-privileged/agent_worker_role.sql and assets/agent-studio schema/registry seed. Inspect SQL itself and existing CMS migration runner. DBA provisions restricted role separately; never broaden CMS privileges.

Compare final combined filenames AND applied migration ledger first. If200/201/202 collide with different owner migrations, jointly assign unused ordered filenames/references before execution; never overwrite an applied migration. DO NOT apply standalone196/197 alongside these. Those old SQL copies are deliberately absent; references in historical reports are provenance only.

Preserve FORCE RLS,transaction-local parameterized tenant context,explicit predicates,restricted NOBYPASSRLS worker and negative public-table permissions. CMS toolSeed/runtime assets are the CMS startup path; python_seed_reference is existing Python support, not a duplicate CMS startup implementation. Schema/seed runtime copies are intentional byte-equal assets. Eleven executable tools; human_approval excluded.

No migrations/DB calls ran now. Retained isolated verification is PG19; confirm deployment and target PG15/16 acceptance jointly. Do not use production DBs for tests.
''')
doc('05_CMS_BACKEND/README.md','''# Complete cumulative CMS change set

Cumulative_Change_Manifest.json compares latest integration files directly with protected original CMS. Includes initial Antigravity work plus all later Codex backend/access/frontend changes, not only the final incremental task. Each original relative_path maps to package_path; database files stored once in04,frontend once in07. Compare/reconcile owner files before integrating full sources.

Includes management/catalog/YAML/versioning/bindings/AI draft generation;jobs/pins/outbox/dispatcher/consumer;approval/imports;reliability/observability/runtime/shutdown;capabilities/task review;shared PI/storage services;tests;dependency/config changes. Existing document-copy/bulk/brief/MCP changes are scoped verified integration/type-safety corrections, not additional architecture.

Requires existing CMS repository. integration_context is unchanged workspace/build reference, not extra source changes. Relevant unchanged tests/helpers are included for existing-suite context. The unchanged backend/tests/helpers/loadTestEnv.ts is deliberately omitted because it contains a hardcoded local test password; use the existing owner CMS helper with explicit isolated WOCKHARDT_TEST_URL and DATABASE_URL rather than shipping that credential. Reconcile backend/package.json/root pnpm-lock through existing pnpm conventions; dependencies are not vendored. Use09 handoff for configuration VARIABLE NAMES; approved credentials/URLs/regions/buckets belong outside this ZIP. No env files/values supplied. Missing SQS config leaves CMS polling inactive.

Keep existing authorization,audit,business validation and synchronous PI/Harvest paths. Historical test/build/protection evidence in10 was not rerun now.
''')
doc('07_CMS_FRONTEND/README.md','''# Reusable native CMS panels

Latest frontend/src/features/agent-studio Jobs,Approvals,result/import panels;shared api/types/query keys;AuthContext capabilities;tests and isolated scratchpad harness. No production route/shell,Agents tab,Designer,sidebar or query provider was added.

Mount inside owner's single /app/agent-studio per09 frontend handoff. Preserve existing WHITE SIDEBAR,DARK NAVY GLOBAL HEADER,global search,tenant theme,typography,auth,API client and React Query provider. Owner owns Agents/Designer/canvas/workspace/nav/menu/i18n/notification alias. Tenant/user scope isolates query caches; backend session is authority. Approval-only users use task projection,not broader job rights.

The scratchpad harness is TEST ONLY with controlled APIs/simulated worker results,not a separate product app. Verified panel screenshots in08 are distinct from the conceptual mockup and do not prove final owner shell/cloud execution.
''')
doc('08_UI_DESIGN/README.md','''# Conceptual versus browser-verified UI

CMS_AGENT_STUDIO_FRONTEND_ANALYSIS.md records actual source patterns and ownership. Pursotham:single workspace,Agents,Designer/canvas,navigation. Triveni:Jobs,Approvals,result/import panels.

conceptual_mockups/Sciagen CMS Agent Studio Designer-2.png is a pre-existing CONCEPT,not tested implementation. Its dark sidebar/light header,illustrative tool versions/model IDs and owner Designer features do NOT override final design:WHITE SIDEBAR and DARK NAVY HEADER with existing global search/theme/primitives. Do not implement unsupported operations from the picture.

browser_verified holds ACTUAL controlled Chrome screenshots from final independent stage,desktop1440x960/narrow390x844. They show reusable panels with CMS primitives/theme and synthetic fixtures,not final owner shell or live worker/cloud acceptance. No private business screenshot/PDF is included.
''')
doc('09_INTEGRATION_CONTRACTS/Precedence.md','''# Current integration precedence

Current explicit accepted architecture and latest CMS backend/frontend handoffs govern over historical example/proposed allocations. Shared schema/BaseTool/ToolContext/exact registry source define serialized contracts. Integrated200/201/202 supersede standalone196/197 for CMS deployment. PURSOTHAM_INTEGRATION_CONTRACT defines worker/foundation boundary; current CMS handoffs add exact routes,permissions,task projection and panel contracts. C07 historical-source patch must be compared with latest owner files. Concepts/example identifiers do not override actual schema/catalog/UI requirements.

Canonical successful status COMPLETED; existing DONE compatible. SQS types start,resume,done with stable UUID event_id/job_id. CMS owns creation/pins/outbox/finalization; Python worker owns dynamic execution/checkpoints and one authoritative result plus matching durable done-outbox. Never add duplicate CMS results or ack before durable processing. No Python REST API.

CMS explicitly confirms business import after state/permission/source/eligibility/checksum/count validation. Claims remain drafts;PI append-only. Workflow approval is separate. Task-scoped review does not grant run/manage. Rejection/expiry,active cancellation confirmation,artifact-only materialization and highlighting remain joint policy. Eleven production tools;human_approval gated. Legacy synchronous processing stays active until joint acceptance.
''')
doc('10_TEST_EVIDENCE/README.md','''# Historical test evidence - no regression rerun

Separate stages may overlap; do not sum as distinct cases or claim newly executed/live integration.

-89 foundation/tools:01_foundation_tools/CMS_AGENT_INDEPENDENT_ACCEPTANCE_REPORT.md. Older final report records81 before later acceptance. package_verification contains component12/77/etc.subsets; a standalone89 raw execution log was not retained/found and is not fabricated.
-121 backend:02_cms_backend/final-targeted-tests.log,121 pass0fail;retained migration/typecheck/build/protection evidence.
-42 C07:03_c07/adapter-tests.log,controlled mocks/Stubber,not live AWS.
-43 final independent:04 backend-tests9 +backend-lifecycle-regression10 +frontend-contract-tests10 +browser-tests14. Controlled worker/API fixtures;actual headless Chrome panel testing,not live worker.

Database runtime evidence is isolated PostgreSQL19;target15/16 acceptance remains pending. All retained backend/frontend/panel build/typecheck results are historical,not rerun now. Browser screenshots live once under08/browser_verified. Reports describe earlier stage limitations; follow current contracts/deploy instructions.

Text evidence is UTF-8 normalized;credentialed URL userinfo,bearer/signed parameters and non-synthetic email addresses redacted where found. Source implementation remains exact. Sanitization_Record records changed copies. Packaging hash verification is not execution verification.
''')
jd('00_START_HERE/Missing_References.json',{'missing_filenames':MISSING,'note':'No fabricated replacements; specified plan,guide,revised split available.'})
# Packaging verification only: inspect existing bytes, not tests or live services.
schema='04_DATABASE/backend/src/assets/agent-studio/agent-spec.schema.json';seed='04_DATABASE/backend/src/assets/agent-studio/tool_registry_seed.json'
assert sha(P[schema])==sha(P['02_SHARED_FOUNDATION/foundation/schemas/agent-spec.schema.json'])
assert sha(P[seed])==sha((F/'seed/tool_registry_seed.json').read_bytes())
v=json.loads(P[seed]);v=v if isinstance(v,list) else v.get('tools',[]);assert len(v)==11 and 'human_approval' not in [x.get('name') for x in v]
for n in ['200_agent_schema.sql','201_agent_worker_permissions_and_pgtrgm.sql','202_agent_integrity_hardening.sql']:assert '04_DATABASE/backend/src/db/pg-migrations/'+n in P
assert not any(re.search(r'/(196_agent_schema|197_agent_worker_permissions_and_pgtrgm)\.sql$',k) for k in P)
protection=[];old=json.loads((R/'reports/triveni-final/baseline.json').read_text())
for key in ['original','foundation']:
 info=old[key];bad=[k for k,h in info['files'].items() if not (Path(info['root'])/k).is_file() or sha((Path(info['root'])/k).read_bytes())!=h];assert not bad,(key,bad)
 protection.append({'scope':key,'checked_files':len(info['files']),'changed_or_missing':0,'scope_note':'Prior source-only baseline exclusions apply; no environments/dependencies/caches/build reports.'})
info=json.loads((C/'evidence/baseline.json').read_text())['agent_snapshot']
for k,h in info['files'].items():assert sha((Path(info['root'])/k).read_bytes())==h,k
protection.append({'scope':'owner_historical_snapshot','checked_files':len(info['files']),'changed_or_missing':0,'note':'Historical local snapshot,not current remote-tip claim.'})
for p,h in INPUTS.items():assert sha(Path(p).read_bytes())==h,p
jd('10_TEST_EVIDENCE/Packaging_Source_Protection.json',{'packaging_only':True,'protected_scopes':protection,'read_source_and_frozen_inputs_unchanged':len(INPUTS),'implementation_changes':False,'git_operations':False,'database_cloud_ai_calls':False})
jd('10_TEST_EVIDENCE/Sanitization_Record.json',{'copies_changed_for_encoding_or_redaction':SAN,'source_implementation':'Byte-exact,not rewritten','private_data':'Only named project reference PDFs/DOCX and inspected conceptual mockup;no private business PDFs,dumps,cookies,env','synthetic_test_data':'Controlled fixture passwords/IDs are not production credentials.'})
patterns=[('aws_key',rb'(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])'),('anthropic_key',rb'sk-ant-[A-Za-z0-9_-]{30,}'),('private_key',rb'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----'),('credentialed_db_url',rb'postgres(?:ql)?://[^/\s:@]+:[^@\s]+@')]
findings=[]
for k,b in P.items():
 assert not any(x in SKIP or x.startswith('.env') or 'cookie' in x.lower() for x in Path(k).parts),k
 assert Path(k).suffix.lower() not in BAD,k
 blobs=[b]
 if k.endswith('.docx'):
  from io import BytesIO
  with zipfile.ZipFile(BytesIO(b)) as z:assert z.testzip() is None;blobs=[z.read(n) for n in z.namelist() if n.endswith('.xml')]
 if k.endswith('.pdf'):
  import fitz
  with fitz.open(stream=b,filetype='pdf') as pdf:blobs=[('\n'.join(p.get_text() for p in pdf)).encode('utf-8')]
 for label,pat in patterns:
  if any(re.search(pat,v) for v in blobs):findings.append({'path':k,'pattern':label})
(E/'scan-findings.json').write_text(json.dumps(findings,indent=2),encoding='utf-8');assert not findings,'Review scan-findings.json before packaging'
required=['00_START_HERE/README.md','00_START_HERE/Implementation_Status.md','00_START_HERE/Integration_Order.md','00_START_HERE/Remaining_Blockers.md','02_SHARED_FOUNDATION/foundation/base_tool.py','02_SHARED_FOUNDATION/foundation/registry.py','02_SHARED_FOUNDATION/foundation/contracts.py','02_SHARED_FOUNDATION/foundation/tool_context.py','05_CMS_BACKEND/backend/src/index.ts','05_CMS_BACKEND/backend/src/routes/agentJobs.ts','05_CMS_BACKEND/backend/src/routes/auth.ts','05_CMS_BACKEND/backend/package.json','05_CMS_BACKEND/pnpm-lock.yaml','06_SQS_S3_ADAPTERS/C07_ADAPTER_CHANGES.diff','07_CMS_FRONTEND/frontend/src/features/agent-studio/jobs/JobsPanel.tsx','07_CMS_FRONTEND/frontend/src/features/agent-studio/approvals/ApprovalsPanel.tsx','07_CMS_FRONTEND/frontend/src/features/agent-studio/review/ReviewImportPanel.tsx']
for k in required:assert k in P,k
groups=collections.defaultdict(list)
for k,b in P.items():
 if Path(k).suffix in {'.py','.ts','.tsx','.sql','.json'} and len(b)>50:groups[sha(b)].append(k)
jd('00_START_HERE/Package_Verification.json',{'required_paths_present':len(required),'candidates':12,'executable_tools':11,'human_approval_enabled':False,'schema_seed_parity':True,'frozen_source_parity':parity,'source_inputs_unchanged':len(INPUTS),'secret_scan':'No common live-key/private-key/credentialed-URL pattern matches in payload text,DOCX XML,project PDF text','obsolete_SQL_196_197':False,'regressions_rerun':False,'same_content_paths':[v for v in groups.values() if len(v)>1],'duplicates_note':'Runtime schema/seed copies and synthetic fixtures may be byte-equal intentionally;upstream C07 is comparison only;no obsolete nested frozen implementations.'})
mp='00_START_HERE/Master_Manifest.json'
counts=collections.Counter(k.split('/')[0] for k in P)
jd(mp,{'package':OUT.name,'date':'2026-12-13','timezone':'Asia/Calcutta','purpose':'Consolidated packaging/documentation only','file_count_excluding_self':len(P),'folder_counts_excluding_self':dict(sorted(counts.items())),'hash':'SHA-256','self_exclusion':mp+' is excluded from its own file hashes; external archive SHA-256 covers it.','missing_references':MISSING,'files':[{'path':k,**M[k]} for k in sorted(P)]})
with zipfile.ZipFile(OUT,'x',zipfile.ZIP_DEFLATED,compresslevel=9) as z:
 for k in sorted(P):z.writestr(k,P[k])
with zipfile.ZipFile(OUT) as z:
 assert z.testzip() is None;assert len(z.namelist())==len(set(z.namelist()))==len(P)
 for k in z.namelist():assert not k.startswith('/') and '..' not in Path(k).parts
 m=json.loads(z.read(mp));assert set(x['path'] for x in m['files'])==set(z.namelist())-{mp}
 for x in m['files']:assert len(z.read(x['path']))==x['bytes'] and sha(z.read(x['path']))==x['sha256'],x['path']
 for c in changes:assert sha(z.read(c['package_path']))==c['current_sha256'],c['relative_path']
for p,h in INPUTS.items():assert sha(Path(p).read_bytes())==h,p
result={'zip_path':str(OUT),'bytes':OUT.stat().st_size,'mib':round(OUT.stat().st_size/1048576,3),'sha256':sha(OUT.read_bytes()),'files':len(P),'folders':dict(sorted(collections.Counter(k.split('/')[0] for k in P).items())),'cumulative_changed_files':len(changes),'backend_changed':len([x for x in changes if x['relative_path'].startswith('backend/')]),'frontend_changed':len([x for x in changes if x['relative_path'].startswith('frontend/')]),'missing_references':MISSING,'zip_crc':'passed','all_manifest_payload_hashes':'passed','latest_source_hash_comparison':'passed','required_paths':'passed','secret_pattern_scan':'passed','protected_scopes':protection,'regressions_rerun':False}
(E/'CMS_AGENT_TRIVENI_MASTER_HANDOFF_VERIFICATION.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
OUT.with_suffix('.zip.sha256').write_text(result['sha256']+'  '+OUT.name+'\n',encoding='ascii')
(E/'Master_Manifest.json').write_bytes(P[mp]);print(json.dumps(result,indent=2))
