from pathlib import Path
import json,hashlib,re,zipfile,os
r=Path(r'C:\Users\Chinthala Triveni\Desktop\CMS_Agent_Backend_Integration');e=r/'reports/cms-integration';h=Path(r'C:\Users\Chinthala Triveni');base=json.loads((e/'baseline.json').read_text(encoding='utf-8'))['files']
def sha(b):return hashlib.sha256(b).hexdigest()
for n,count in [('milestone-tests.log',14),('lifecycle-regressions.log',21),('access-and-legacy-tests.log',26),('browser-tests.log',15),('browser-final-focused.log',4)]:
 s=(e/n).read_text(encoding='utf-8');assert re.search(r'pass\s+'+str(count)+r'\b',s) and re.search(r'fail\s+0\b',s),n
for n in ['backend-typecheck','frontend-typecheck','backend-build','frontend-build','panel-build']:assert 'EXIT_CODE=0' in (e/(n+'.log')).read_text(encoding='utf-8'),n
for n in ['migrations-fresh.log','migrations-upgrade.log']:
 s=(e/n).read_text(encoding='utf-8');assert '"agent_tables": 13' in s and '"repeat_runner": "passed"' in s,n
matched=[]
for n in ['agent-spec.schema.json','tool_registry_seed.json']:
 assert (r/'backend/src/assets/agent-studio'/n).read_bytes()==(r/'backend/assets/agent-studio'/n).read_bytes();matched.append(n)
for n in ['200_agent_schema.sql','201_agent_worker_permissions_and_pgtrgm.sql','202_agent_integrity_hardening.sql']:
 a=r/'backend/src/db/pg-migrations'/n;assert a.read_bytes()==(r/'backend/pg-migrations'/n).read_bytes();assert sha(a.read_bytes())==base[a.relative_to(r).as_posix()];matched.append(n)
text=(r/'backend/dist/index.mjs').read_text(encoding='utf-8');assert all(v in text for v in ['agent_source_too_large','request_response_queues_must_differ'])
assert any('Artifact link expired.' in p.read_text(encoding='utf-8') for p in (r/'reports/triveni-final/panel-build/assets').glob('*.js'))
(e/'build-asset-verification.json').write_text(json.dumps({'matched_runtime_assets':matched,'new_backend_guards_and_panel_expiry_bundled':True},indent=2),encoding='utf-8')
skip={'.git','node_modules','.venv','__pycache__','dist','.cache','.ruff_cache','.pytest_cache','reports','c07_adapter_preparation'};changes=[]
for d,dirs,names in os.walk(r):
 dirs[:]=[x for x in dirs if x not in skip]
 for n in names:
  if n.startswith('.env') or n=='cookies.txt' or n.startswith('CMS_AGENT_CMS_INTEGRATION_HANDOFF.zip'):continue
  p=Path(d)/n;k=p.relative_to(r).as_posix();digest=sha(p.read_bytes())
  if base.get(k)!=digest:changes.append({'path':k,'change':'modified' if k in base else 'added','sha256':digest,'bytes':p.stat().st_size})
(e/'modified-files.json').write_text(json.dumps(changes,indent=2),encoding='utf-8')
for k,digest in base.items():
 if k.endswith('.zip'):assert sha((r/k).read_bytes())==digest,k
payload={};records=[];san=[]
def add(p,k=None,safe=False):
 k=k or p.relative_to(r).as_posix();assert k not in payload,k;b=p.read_bytes();data=b
 if safe:
  s=b.decode('utf-8-sig',errors='replace');s=re.sub(r'(postgres(?:ql)?://)[^\s/@]+@',r'\1[REDACTED_USERINFO]@',s);s=re.sub(r'(?i)([?&](?:X-Amz-Signature|X-Amz-Credential|token|session)=)[^\s&"<>]+',r'\1[REDACTED]',s);data=s.encode('utf-8')
  if data!=b:san.append(k)
 payload[k]=data;records.append({'path':k,'sha256':sha(data),'bytes':len(data),'origin':str(p),'treatment':'sanitized reference/evidence' if safe else 'exact copy'})
for x in changes:add(r/x['path'])
extra=['backend/src/db/pg-migrations/'+n for n in ['200_agent_schema.sql','201_agent_worker_permissions_and_pgtrgm.sql','202_agent_integrity_hardening.sql']]+['backend/src/assets/agent-studio/agent-spec.schema.json','backend/src/assets/agent-studio/tool_registry_seed.json','backend/tests/agentStudioLifecycle.test.ts','backend/tests/agentStudioTriveni.test.ts','backend/tests/piSectionsFromPdfRoute.test.ts','backend/tests/claimsHarvestAcceptRoute.test.ts','backend/tests/claimsHarvestBatchRoute.test.ts']+['scratchpad/triveni-ui-harness/'+n for n in ['index.html','entry.tsx','harness.css','build.mjs','README.md']]
for rel in extra:
 if rel not in payload:add(r/rel)
for p in e.glob('*.log'):add(p,safe=True)
for n in ['modified-files.json','test-summary.json','source-reconciliation.json','source-protection.json','build-asset-verification.json']:add(e/n,safe=True)
for p in (e/'browser').glob('*.png'):add(p)
for n in ['CMS_AGENT_FINAL_COMPATIBILITY_AND_INTEGRATION_PLAN.md','PURSOTHAM_WORKER_INTEGRATION_HANDOFF.md']:add(h/'Downloads'/n,'references/'+n,True)
add(h/'CMS_Agent_Reusable_Tools/CMS_Agent_Integration_Local/handoff/PURSOTHAM_INTEGRATION_CONTRACT.md','references/PURSOTHAM_INTEGRATION_CONTRACT.md',True)
readme='''# CMS integration handoff

Start with CMS_AGENT_CMS_INTEGRATION_REPORT.md, shared decisions, acceptance plan and deployment readiness. This reviewed change set builds on the existing master/CMS integration copy. Preserve relative paths and compare newer owner files; never blindly overwrite.

Resolver SQL under backend/proposals is UNAPPROVED, outside automatic migrations, isolated-test guarded and rolled back after verification. Do not install until Pursotham/DBA approval. Integrated200/201/202 are unchanged references; do not also apply standalone196/197 or legacy worker Alembic. Provisioning script changes comments only.

Checksum capture defaults off; immutable retention/actual S3 version and worker enforcement remain joint dependencies. Feature bridge stays inactive; legacy PI/Harvest remains synchronous. No actual worker/AWS/Claude run or deployment occurred. No Git operations or prior frozen package changes.

Tests require the existing CMS dependencies and existing unchanged helpers. loadTestEnv.ts is not copied because its fallback contains a local test password. Always explicitly set both DATABASE_URL and WOCKHARDT_TEST_URL to guarded isolated databases. New migration probe requires empty dedicated databases and refuses an initialized one. Synthetic fixture IDs/passwords are test data only.

Fresh tests:14milestone+21lifecycle+26access/legacy+15browser=76passed;four overlapping browser repeats separately. PG19 fresh/upgrade/repeat passed;target15/16 pending. Backend/frontend typechecks and builds plus isolated panelbuild passed. Historical reference commands do not authorize Git/service execution; follow current ownership/contracts.

Manifest.json hashes every other payload;its self-exclusion is covered by external ZIP SHA-256. Environment files,credentials,private PDFs,dumps,dependencies,caches and generated bundles are excluded. Source files are not rewritten for sanitization.
'''.encode()
for k,b in [('README.md',readme),('Sanitization_Record.json',json.dumps({'sanitized_copies':san,'source':'exact bytes;only controlled test fixtures'},indent=2).encode())]:payload[k]=b;records.append({'path':k,'sha256':sha(b),'bytes':len(b),'origin':'generated packaging documentation'})
for k,b in payload.items():
 assert not any(x in {'.git','node_modules','.venv','__pycache__','dist','.cache'} or x.startswith('.env') or 'cookie' in x.lower() for x in Path(k).parts),k
 assert not k.endswith(('.dump','.db','.sqlite','.pdf','.pyc')),k
 if not k.endswith('.png'):
  for pattern in [rb'(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])',rb'sk-ant-[A-Za-z0-9_-]{30,}',rb'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',rb'postgres(?:ql)?://[^/\s:@]+:[^@\s]+@']:assert not re.search(pattern,b),k
payload['Manifest.json']=json.dumps({'package':'CMS_AGENT_CMS_INTEGRATION_HANDOFF.zip','date':'2026-12-13','baseline':'Prior frozen master/existing CMS integration copy','self_exclusion':'Manifest.json excluded from own hashes;external ZIP checksum covers it','files':sorted(records,key=lambda x:x['path'])},indent=2).encode()
out=r/'CMS_AGENT_CMS_INTEGRATION_HANDOFF.zip';assert not out.exists()
with zipfile.ZipFile(out,'x',zipfile.ZIP_DEFLATED) as z:
 for k in sorted(payload):z.writestr(k,payload[k])
with zipfile.ZipFile(out) as z:
 assert z.testzip() is None;assert len(z.namelist())==len(set(z.namelist()))
 m=json.loads(z.read('Manifest.json'));assert set(v['path'] for v in m['files'])==set(z.namelist())-{'Manifest.json'}
 for x in m['files']:assert sha(z.read(x['path']))==x['sha256']
 for x in changes:assert sha(z.read(x['path']))==x['sha256']
v={'path':str(out),'bytes':out.stat().st_size,'sha256':sha(out.read_bytes()),'files':len(payload),'authored_changed_files':len(changes),'zip_integrity':'passed','payload_hashes':'passed','exclusion_scan':'passed','primary_tests':76,'overlapping_browser_repeats':4,'PG15_16':'unavailable locally','worker_AWS_Claude':'not executed','prior_packages_unchanged':True}
(e/'package-verification.json').write_text(json.dumps(v,indent=2),encoding='utf-8');out.with_suffix('.zip.sha256').write_text(v['sha256']+'  '+out.name+'\n',encoding='ascii');print(json.dumps(v,indent=2))
