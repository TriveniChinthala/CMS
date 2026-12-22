import json
from pathlib import Path

# Load verified mapping for the 108 checks checklist
with open('scripts/mapping_16_cols.json', 'r', encoding='utf-8') as f:
    cms_108 = json.load(f)

md = []
md.append("# 09: CMS–Pre-MLR Implementation Execution Plan\n")
md.append("> **Document Reference:** `Integration_Documents/09_CMS_PreMLR_Implementation_Execution_Plan.md`  \n")
md.append("> **Purpose:** Comprehensive, ordered engineering roadmap for integrating Pre-MLR Review functionality into CMS without modifying existing checks, agents, or database schemas.  \n")
md.append("> **Status:** Planning Specification (Ready for Review & Phased Execution).  \n\n")

md.append("## 1. Executive Summary & Core Objective\n\n")
md.append("The objective of this project is to integrate the completed **Pre-MLR Review** system (57 specialized agents, 484 checks) into the existing **CMS** (Compliance Management System). The integration enables CMS users to initiate autonomous promotional material reviews directly from the CMS Document Detail screen and receive granular, citation-backed compliance findings.\n\n")
md.append("### Key Architectural Principles\n")
md.append("1. **Zero Disruption to Pre-MLR:** The 484 checklist definitions and 57 agents remain completely intact. The 376 non-CMS checks continue using their existing RAG and rule retrieval pipelines.\n")
md.append("2. **Ground-Truth Context Injection:** For the 108 CMS checks, CMS collects authoritative reference data (PI sections, claims, guidelines, rules) once per review and passes it via a standardized `cms_context` payload conforming to `docs/cms_context.schema.json`.\n")
md.append("3. **Asynchronous Non-Blocking Execution:** Reuses Pre-MLR's existing asynchronous job store and background worker pipeline. CMS triggers the review and polls progress without holding open long HTTP connections.\n")
md.append("4. **Graceful Fallback:** If reference data is unconfigured in CMS, the provider contract returns `not_configured`, causing dependent checks to cleanly yield `needs_review` with clear remediation notes, preventing false passes or execution crashes.\n\n")

md.append("## 2. Phased Implementation Roadmap (8 Logical Stages)\n\n")
md.append("The implementation is structured into 8 sequential stages with explicit entry and exit criteria:\n\n")

stages = [
    {
        "num": "Stage 1",
        "title": "Resolve Business Decisions & Confirm Integration Contract",
        "scope": "Architecture & Governance",
        "entry": "Completion of Phase 1 & 2 analysis documents (01 to 08).",
        "tasks": [
            "Conduct formal stakeholder review of the 4 business decisions in Document 07.",
            "Obtain sign-off on: (1) Disclaimer strategy, (2) EU country scope mapper, (3) Draft audience proxy, (4) Class D audit record handling.",
            "Finalize the API request/response contract defined in Document 05."
        ],
        "exit": "Formal approval of all 4 decisions; frozen API contract specification."
    },
    {
        "num": "Stage 2",
        "title": "Implement CMS Context Collection Service",
        "scope": "CMS Backend",
        "entry": "Approval of Stage 1 contract.",
        "tasks": [
            "Implement `backend/src/services/compliance/cmsContextBuilder.ts` using direct `TenantDb` connection pooling.",
            "Implement the 12 modular data providers conforming to `docs/cms_provider_spec.csv`.",
            "Integrate the 4-status provider contract (`configured`, `partially_configured`, `not_configured`, `feature_unavailable`) and `checkTablesExist` from `backend/src/services/compliance/providerContract.ts`.",
            "Integrate EU country resolution using `backend/src/config/euCountries.ts`.",
            "Validate serialized `cms_context` output against `docs/cms_context.schema.json`.",
            "Write comprehensive unit tests in `backend/tests/cmsContextBuilder.test.ts`."
        ],
        "exit": "100% of unit tests passing; verified context payload generated for Tenant 1 Document 7."
    },
    {
        "num": "Stage 3",
        "title": "Extend Pre-MLR Request Handling to Receive CMS Context",
        "scope": "Pre-MLR Backend",
        "entry": "Stage 2 context payload validated.",
        "tasks": [
            "Extend `mlr_backend/api/schemas.py` to accept `cms_context` in review requests.",
            "Update `mlr_backend/api/routes.py` to pass `cms_context` into `enqueue_review`.",
            "Update `mlr_backend/worker.py` and `mlr_backend/agents/context.py` to store `cms_context` in `ReviewContext`.",
            "Update `mlr_backend/agents/planned_agents.py` so that mapped CMS items inject `ctx.cms_context` ground truth into prompts.",
            "Verify all existing 11 unit tests in `pre_mlr_review/tests/test_cms_108_mapping.py` continue to pass."
        ],
        "exit": "Pre-MLR accepts `cms_context` without error; existing checks unaffected."
    },
    {
        "num": "Stage 4",
        "title": "Connect CMS Backend with Pre-MLR Backend",
        "scope": "CMS Backend & Pre-MLR Integration",
        "entry": "Stages 2 and 3 complete.",
        "tasks": [
            "Configure Pre-MLR service URL in `backend/src/config/env.ts` (`PREMLR_API_URL`).",
            "Implement `backend/src/services/compliance/premlrClient.ts` (HTTP client for triggering review and polling progress).",
            "Implement CMS API endpoints in `backend/src/routes/documents.ts`: `POST /api/documents/:id/premlr-review` and `GET /api/documents/:id/premlr-status`.",
            "Implement findings persistence to store returned report JSON into `mlr_check_results`."
        ],
        "exit": "CMS backend successfully triggers Pre-MLR review, polls to completion, and stores findings."
    },
    {
        "num": "Stage 5",
        "title": "Display Returned Assessment Results in CMS UI",
        "scope": "CMS Frontend",
        "entry": "Stage 4 API endpoints functioning.",
        "tasks": [
            "Implement `frontend/src/components/documents/PreMlrReviewTab.tsx` inside Document Detail page.",
            "Build KPI summary bar (Passed, Flagged, Needs Review tallies).",
            "Build filterable findings list (Medical, Legal, Regulatory, Marketing).",
            "Integrate PDF page/bbox highlighting viewer for flagged findings.",
            "Implement reviewer action controls (accept finding, add reviewer notes, proceed to workflow transition)."
        ],
        "exit": "Reviewers can view, filter, and interact with Pre-MLR findings directly in CMS UI."
    },
    {
        "num": "Stage 6",
        "title": "End-to-End Validation of the 108 CMS-Specific Checks",
        "scope": "Quality Assurance & Testing",
        "entry": "Stage 5 UI complete.",
        "tasks": [
            "Execute end-to-end review on ACAROID promotional PDF (Document 7).",
            "Verify each of the 108 checks against expected behavior across all 12 modules.",
            "Verify that unconfigured providers cleanly yield `needs_review` with descriptive rationales.",
            "Verify that Class A deterministic checks pass through CMS validator results accurately.",
            "Verify that Class D item 473 surfaces audit flag timestamp correctly."
        ],
        "exit": "108/108 checks verified with documented test results."
    },
    {
        "num": "Stage 7",
        "title": "Regression Testing of Existing CMS & Pre-MLR Functionality",
        "scope": "Regression Testing",
        "entry": "Stage 6 test execution complete.",
        "tasks": [
            "Run full CMS automated test suite (`pnpm --filter backend test`, `pnpm run typecheck`).",
            "Run full Pre-MLR test suite (`pytest pre_mlr_review/tests/`).",
            "Verify that existing non-CMS checks (the other 376 checks) execute identically via RAG.",
            "Verify standard CMS document authoring, approval workflows, and publish gates are unaffected."
        ],
        "exit": "Zero regressions across CMS and Pre-MLR suites."
    },
    {
        "num": "Stage 8",
        "title": "Deployment, Operational Monitoring & Rollback Guide",
        "scope": "DevOps & Production Readiness",
        "entry": "Stage 7 regression testing passed.",
        "tasks": [
            "Prepare environment configuration documentation (`.env.production`).",
            "Configure Docker Compose / container networking between CMS and Pre-MLR.",
            "Implement operational health check and latency logging in `backend/src/routes/health.ts`.",
            "Document rollback procedures and feature-flag kill switches."
        ],
        "exit": "Production deployment runbook signed off."
    }
]

for s in stages:
    md.append(f"### {s['num']}: {s['title']} ({s['scope']})\n")
    md.append(f"- **Entry Criteria:** {s['entry']}\n")
    md.append(f"- **Key Implementation Tasks:**\n")
    for t in s['tasks']:
        md.append(f"  - {t}\n")
    md.append(f"- **Exit / Acceptance Criteria:** {s['exit']}\n\n")

md.append("## 3. CMS-Side vs. Pre-MLR-Side Task Separation\n\n")

md.append("### A. CMS-Side Responsibilities & Scope\n")
md.append("1. **Entity Management:** CMS remains the authoritative source for promotional documents, brand guidelines, PI labels, approved claims, terminology, and user roles.\n")
md.append("2. **Context Gathering:** CMS backend implements `cmsContextBuilder.ts` to query the 12 modular providers via direct `TenantDb` SQL queries (no external HTTP calls).\n")
md.append("3. **Job Orchestration Client:** CMS acts as an HTTP client calling Pre-MLR's `POST /reviews` endpoint and polling `GET /reviews/{id}`.\n")
md.append("4. **Findings Ingestion:** CMS stores returned JSON reports in `mlr_check_results` and renders the reviewer UI tab.\n\n")

md.append("### B. Pre-MLR-Side Responsibilities & Scope\n")
md.append("1. **Autonomous Review Engine:** Pre-MLR receives the promotional PDF and `cms_context` JSON payload.\n")
md.append("2. **Content Extraction & Classification:** Pre-MLR extracts text, layout coordinates (page, bbox), and style facts, classifying content into semantic groups.\n")
md.append("3. **Agent Routing & Evaluation:** Pre-MLR dispatches the 108 checks to its 31 specialized agents. For CMS checks, agents evaluate copy against `cms_context` ground-truth text.\n")
md.append("4. **Report Assembly:** Pre-MLR serializes item-level findings (`checklist_id`, status, rationale, recommendation, citation bboxes) and returns the report.\n\n")

md.append("## 4. Exact Existing Files, Proposed New Files, and Purpose of Changes\n\n")

files_table = [
    {
        "file": "`backend/src/services/compliance/cmsContextBuilder.ts`",
        "system": "CMS Backend",
        "action": "PROPOSED NEW FILE",
        "purpose": "Assembles the complete `cms_context` payload across the 12 modules using TenantDb connections. Validates against `cms_context.schema.json`."
    },
    {
        "file": "`backend/src/services/compliance/premlrClient.ts`",
        "system": "CMS Backend",
        "action": "PROPOSED NEW FILE",
        "purpose": "HTTP client for communicating with Pre-MLR backend: triggers review, polls status, and retrieves completed report JSON."
    },
    {
        "file": "`backend/src/routes/documents.ts`",
        "system": "CMS Backend",
        "action": "EXISTING FILE MODIFICATION",
        "purpose": "Add endpoints `POST /api/documents/:id/premlr-review` and `GET /api/documents/:id/premlr-status` to trigger and monitor reviews."
    },
    {
        "file": "`backend/src/config/env.ts`",
        "system": "CMS Backend",
        "action": "EXISTING FILE MODIFICATION",
        "purpose": "Add environment variable `PREMLR_API_URL` (default: `http://localhost:8000`) and timeout configurations."
    },
    {
        "file": "`frontend/src/components/documents/PreMlrReviewTab.tsx`",
        "system": "CMS Frontend",
        "action": "PROPOSED NEW FILE",
        "purpose": "UI component displaying Pre-MLR review results, KPI summaries, category filters, and interactive PDF bounding-box highlights."
    },
    {
        "file": "`frontend/src/pages/documents/DocumentDetailPage.tsx`",
        "system": "CMS Frontend",
        "action": "EXISTING FILE MODIFICATION",
        "purpose": "Add the 'Pre-MLR Review' tab to the Document Detail navigation bar and wire it to `PreMlrReviewTab`."
    },
    {
        "file": "`pre_mlr_review/mlr_backend/api/schemas.py`",
        "system": "Pre-MLR Backend",
        "action": "EXISTING FILE MODIFICATION",
        "purpose": "Add optional `cms_context: dict | None = None` and `checklist_scope: str = 'all'` fields to `ReviewRequest`."
    },
    {
        "file": "`pre_mlr_review/mlr_backend/api/routes.py`",
        "system": "Pre-MLR Backend",
        "action": "EXISTING FILE MODIFICATION",
        "purpose": "Update `create_review` to accept and forward `cms_context` to the review worker."
    },
    {
        "file": "`pre_mlr_review/mlr_backend/worker.py`",
        "system": "Pre-MLR Backend",
        "action": "EXISTING FILE MODIFICATION",
        "purpose": "Pass `cms_context` from the worker queue into `ReviewContext`."
    },
    {
        "file": "`pre_mlr_review/mlr_backend/agents/context.py`",
        "system": "Pre-MLR Backend",
        "action": "EXISTING FILE MODIFICATION",
        "purpose": "Store `cms_context` in `ReviewContext` so agents can read ground-truth data during execution."
    },
    {
        "file": "`pre_mlr_review/mlr_backend/agents/planned_agents.py`",
        "system": "Pre-MLR Backend",
        "action": "EXISTING FILE MODIFICATION",
        "purpose": "For mapped CMS items, inject `ctx.cms_context` ground-truth text into agent prompts instead of executing cold RAG retrieval."
    }
]

md.append("| Target File Path | System | Change Nature | Implementation Purpose |\n")
md.append("| :--- | :--- | :---: | :--- |\n")
for f in files_table:
    md.append(f"| {f['file']} | {f['system']} | **{f['action']}** | {f['purpose']} |\n")
md.append("\n\n")

md.append("## 5. APIs and Database Interactions Involved\n\n")

md.append("### A. Database Read Interactions (CMS PostgreSQL `sciagencms_copy`)\n")
md.append("Executed during context collection (`cmsContextBuilder.ts`):\n")
md.append("- `SELECT * FROM documents WHERE id = :docId AND tenant_id = :tenantId`\n")
md.append("- `SELECT s.* FROM pi_sections s JOIN pi_documents p ON s.pi_document_id = p.id WHERE p.brand_id = :brandId AND p.status = 'active'`\n")
md.append("- `SELECT * FROM brand_design_guidelines WHERE brand_id = :brandId`\n")
md.append("- `SELECT * FROM regulatory_rules WHERE country_code = :countryCode AND is_active = true`\n")
md.append("- `SELECT * FROM terminology_rules WHERE (brand_id = :brandId OR brand_id IS NULL) AND is_active = true`\n")
md.append("- `SELECT c.* FROM claims c JOIN document_claims dc ON c.id = dc.claim_id WHERE dc.document_id = :docId`\n")
md.append("- `SELECT * FROM claim_pairings WHERE efficacy_claim_id IN (:claimIds)`\n")
md.append("- `SELECT * FROM hcp_personas WHERE brand_id = :brandId`\n")
md.append("- `SELECT * FROM briefs WHERE resulting_document_id = :docId OR id = :briefId`\n\n")

md.append("### B. Database Write Interactions (CMS PostgreSQL)\n")
md.append("Executed when review completes:\n")
md.append("- `INSERT INTO mlr_check_results (document_id, check_id, checklist_id, status, severity, rationale, recommendation, promotional_text, page_number, bbox_json, created_at) VALUES (...)`\n\n")

md.append("### C. API Interactions Between Systems\n")
md.append("1. **Trigger Review:** `POST http://localhost:8000/reviews` (CMS -> Pre-MLR, multipart with PDF and `cms_context`). Returns `{review_id, status: 'queued'}`.\n")
md.append("2. **Poll Status:** `GET http://localhost:8000/reviews/{id}` (CMS -> Pre-MLR). Returns `{status: 'running'|'completed', progress_done, progress_total}`.\n")
md.append("3. **Retrieve Findings:** `GET http://localhost:8000/reviews/{id}/report` (CMS -> Pre-MLR). Returns full report JSON with `checks` and `checklist_results`.\n\n")

md.append("## 6. Implementation Dependencies & Task Sequence\n\n")

md.append("```mermaid\n")
md.append("flowchart TD\n")
md.append("    S1[Stage 1: Resolve Business Decisions & Freeze Contract] --> S2[Stage 2: Implement CMS Context Builder]\n")
md.append("    S1 --> S3[Stage 3: Extend Pre-MLR Request Handling]\n")
md.append("    S2 --> S4[Stage 4: Connect CMS & Pre-MLR Backends]\n")
md.append("    S3 --> S4\n")
md.append("    S4 --> S5[Stage 5: Display Findings in CMS UI]\n")
md.append("    S5 --> S6[Stage 6: Test All 108 CMS Checks]\n")
md.append("    S6 --> S7[Stage 7: Regression Test CMS & Pre-MLR Suites]\n")
md.append("    S7 --> S8[Stage 8: Deploy & Rollback Runbook]\n")
md.append("```\n\n")

md.append("## 7. Risk Analysis & Rollback Considerations\n\n")

md.append("| Potential Risk | Impact | Likelihood | Prevention & Mitigation Strategy | Rollback Procedure |\n")
md.append("| :--- | :---: | :---: | :--- | :--- |\n")
md.append("| **Pre-MLR Service Downtime** | High | Low | CMS handles connection timeouts gracefully; displays 'Review Service Unavailable' alert in UI. | Disable Pre-MLR tab via feature flag (`ENABLE_PREMLR_TAB=false`). |\n")
md.append("| **Unconfigured Table Crashes Context Builder** | High | Low | Provider Contract enforces `checkTablesExist` and `not_configured` status; dependent checks return `needs_review`. | Fallback to empty context payload; logs warning. |\n")
md.append("| **Long PDF Execution Timeout** | Medium | Medium | Asynchronous polling model prevents HTTP request timeout; Pre-MLR deduplication prevents prompt bloat. | CMS status endpoint reports timeout after 180s and allows user retry. |\n")
md.append("| **Database Locking on mlr_check_results** | Medium | Low | Results written in a single batched transaction upon report completion. | Standard transaction rollback on write error. |\n\n")

md.append("## 8. Comprehensive Testing Strategy\n\n")

md.append("### A. Unit Testing\n")
md.append("- **CMS Context Builder Unit Tests:** `backend/tests/cmsContextBuilder.test.ts` verifying all 12 providers, schema conformance, and 4-status contract.\n")
md.append("- **Pre-MLR Mapping Tests:** `pre_mlr_review/tests/test_cms_108_mapping.py` verifying startup validation of 108 rows, payload paths, and EU country lists (already 11/11 passing).\n\n")

md.append("### B. Integration Testing\n")
md.append("- **Pre-MLR Client Integration Tests:** Mock Pre-MLR HTTP server to test CMS trigger, retry logic, timeout handling, and report parsing.\n")
md.append("- **Payload Round-Trip Testing:** Send full ACAROID context payload from CMS backend to Pre-MLR FastAPI server, verifying JSON serialization and deserialization.\n\n")

md.append("### C. End-to-End Testing Scenarios\n")
md.append("1. **Happy Path:** Document 7 (ACAROID) with full PI, Brand Guidelines, and Claims. Verify complete execution and UI display of passed/flagged findings.\n")
md.append("2. **Partial Configuration Path:** Document with active PI but unseeded Brand Voice Guidelines. Verify that Brand Voice checks cleanly yield `needs_review` while PI checks succeed.\n")
md.append("3. **European Jurisdiction Path:** Document targeting Germany (`DEU`). Verify that EMA regulatory checks 390, 443, and 445 execute automatically via the EU country mapper.\n")
md.append("4. **Deterministic Gate Path:** Document with expired asset license. Verify that Class A check 228 fails deterministically based on CMS publish validator.\n\n")

md.append("## 9. Validation Checklist for All 108 CMS-Specific Checks\n\n")
md.append("During Stage 6, every check is verified against its acceptance criteria:\n\n")

# Group checks by module for the validation checklist
by_module = {}
for it in cms_108:
    mod = it['feature'].split('\n')[0].strip()
    by_module.setdefault(mod, []).append(it)

for mod_name, items_list in sorted(by_module.items()):
    md.append(f"### Module: {mod_name} ({len(items_list)} checks)\n\n")
    md.append("| Item # | Category | Class | Checklist Requirement | Target Agent | Verification Acceptance Criteria |\n")
    md.append("| :---: | :--- | :---: | :--- | :--- | :--- |\n")
    for it in items_list:
        desc = it['requirement'].replace('|', '\\|')
        agent = it['premlr_agent'].split('(')[0].strip()
        criteria = "Pass if matches CMS ground-truth text; Flag if promotional copy deviates or expands scope."
        if it['mapping_type'] == 'Partial Match':
            criteria = "Pass if layout bounding-box satisfies CMS threshold (font size, margin mm, or safety %)."
        elif it['mapping_type'] == 'Requires Discussion':
            criteria = "Verify behavior per approved business decision (audit flag, audience fallback, or EU scope)."
        md.append(f"| {it['cms_id']} | {it['category']} | {it['approach'][:7]} | {desc} | `{agent}` | {criteria} |\n")
    md.append("\n")

md.append("## 10. Preservation Guarantee: Existing 484 Checks & 57 Agents\n\n")
md.append("To ensure zero regression or disruption to the completed Pre-MLR Review engine:\n")
md.append("1. **No Check Modification:** Not a single check prompt or evaluation rubric in `pre_mlr_review/mlr_backend/agents/checklist_registry.json` is modified.\n")
md.append("2. **No Agent Creation or Deletion:** The 57 registered agents remain unchanged. Mapped checks simply receive ground-truth text from `ctx.cms_context` rather than cold RAG retrieval.\n")
md.append("3. **Isolated Code Path:** Non-CMS checks (the remaining 376 checks) continue executing via their existing RAG and rule retrieval pipelines.\n")
md.append("4. **Automated Parity Assertion:** `pre_mlr_review/mlr_backend/core/cms_mapping.py` asserts that the registry contains exactly 484 items and 57 agents on application boot, failing fast if any discrepancy is introduced.\n\n")

md.append("## 11. Governance: The 4 Business Decisions Requiring Pre-Implementation Sign-Off\n\n")
md.append("Implementation must not commence until formal written approval is obtained for the four architectural decisions detailed in `Integration_Documents/07_CMS_PreMLR_Business_Decisions_and_Gaps.md`:\n\n")
md.append("1. **Decision 1 (Disclaimer Strategy):** Approval to adopt Option A (structured disclaimer JSON) with Option B (category-tagged regulatory rules) as the zero-migration bridge for Items 74, 219, 221, and 436.\n")
md.append("2. **Decision 2 (European Scope):** Approval of the configuration-driven EU/EEA country mapping (`backend/src/config/euCountries.ts`) for Items 390, 443, and 445.\n")
md.append("3. **Decision 3 (Draft Audience Proxy):** Approval to evaluate `briefs.audience` and `documents.audience_type` as operational audience proxies for Item 207 during pre-publication draft stages.\n")
md.append("4. **Decision 4 (Class D Audit Handling):** Approval to surface Item 473 (`needs_pi_rereview_since`) as an informational audit card in the Pre-MLR UI rather than a blocking review failure.\n\n")

md.append("## 12. Post-Implementation Acceptance Criteria & Definition of Done\n\n")
md.append("The implementation will be declared complete when all of the following criteria are verified:\n\n")
md.append("- [ ] **Context Builder:** `buildCmsContext()` successfully gathers all 12 providers and validates against `cms_context.schema.json`.\n")
md.append("- [ ] **Pipeline Round-Trip:** CMS backend triggers Pre-MLR review, monitors job completion, and stores findings in `mlr_check_results`.\n")
md.append("- [ ] **UI Presentation:** Document Detail page displays Pre-MLR findings, KPI totals, and interactive PDF bounding-box highlights.\n")
md.append("- [ ] **108 Checks Validated:** All 108 CMS-specific checks pass the Stage 6 verification checklist.\n")
md.append("- [ ] **Zero Regressions:** All existing CMS and Pre-MLR unit and integration tests pass with 0 errors.\n")
md.append("- [ ] **Operational Health:** Health endpoint reports Pre-MLR connection status and latency metrics.\n")

output_path = Path('Integration_Documents/09_CMS_PreMLR_Implementation_Execution_Plan.md')
with open(output_path, 'w', encoding='utf-8') as f:
    f.write(''.join(md))

print(f"Successfully generated {output_path} ({output_path.stat().st_size} bytes)")

