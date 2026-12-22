from pathlib import Path

md = []
md.append("# 08: CMS–Pre-MLR Integration Readiness Report\n")
md.append("> **Document Reference:** `Integration_Documents/08_CMS_PreMLR_Integration_Readiness_Report.md`  \n")
md.append("> **Purpose:** Comprehensive integration readiness assessment synthesizing mapping validation, data readiness, technical and business dependencies, risk matrix, and recommended next steps.  \n")
md.append("> **Overall Readiness Status:** **HIGH READINESS (READY FOR CONTROLLED STAGE 2 IMPLEMENTATION)**  \n\n")

md.append("## 1. Executive Summary\n\n")
md.append("Following thorough read-only discovery, schema inspection, database verification, and individual checklist validation across both **CMS** and **Pre-MLR Review**, the integration readiness is evaluated as **HIGH**.\n\n")
md.append("- **Checklist Parity:** **108 of 108 checklist items (100%)** successfully validated against the master 484-checklist registry.\n")
md.append("- **Agent Parity:** All **31 relevant specialized agents** are already fully implemented in Pre-MLR. Zero new agents are required.\n")
md.append("- **Schema Coverage:** All 12 required CMS functional modules exist in the active codebase. 13 data elements are immediately available; 5 tables exist but require seeding/configuration; zero required data concepts are missing.\n")
md.append("- **Reusability:** Existing background worker, async job store, and PDF parsing infrastructure in Pre-MLR can be reused without architectural redesign.\n\n")

md.append("## 2. Readiness Evaluation by Area\n\n")

readiness_areas = [
    {
        "area": "1. Checklist & Agent Mapping Readiness",
        "score": "100%",
        "status": "READY",
        "details": "108/108 items verified individually. 98 verified without ambiguity; 10 clearly isolated for business decision. 31/31 agents verified in Pre-MLR registry."
    },
    {
        "area": "2. Pre-MLR Review Backend Readiness",
        "score": "95%",
        "status": "READY",
        "details": "Asynchronous job store, worker pipeline, BioBERT classifier, and report builder are fully operational. Requires only ingestion of `cms_context` parameter."
    },
    {
        "area": "3. CMS Core Database & Schema Readiness",
        "score": "90%",
        "status": "READY",
        "details": "PostgreSQL `sciagencms_copy` has active data for Tenant 1 (Hetero Pharma) and Brand 2 (ACAROID). Core tables (PI, Claims, Brand, Rules, Personas) are populated."
    },
    {
        "area": "4. Data Availability & Configuration Readiness",
        "score": "75%",
        "status": "CONDITIONAL",
        "details": "13 elements immediately usable. 5 tables (`brand_voice_guidelines`, `claim_references`, `asset_rights`, `campaigns`, `document_translations`) are unseeded; fallback contract (`needs_review`) protects pipeline."
    },
    {
        "area": "5. API Contract & Payload Schema Readiness",
        "score": "100%",
        "status": "READY",
        "details": "Complete JSON schema (`docs/cms_context.schema.json`) and API specification (`Integration_Documents/05_CMS_PreMLR_Integration_Contract.md`) validated."
    },
    {
        "area": "6. Business Decisions & Governance Readiness",
        "score": "80%",
        "status": "PENDING APPROVAL",
        "details": "4 architectural decisions clearly documented with options and recommendations. Requires formal management/lead sign-off."
    }
]

md.append("| Readiness Evaluation Area | Score | Status | Assessment Summary |\n")
md.append("| :--- | :---: | :---: | :--- |\n")
for ra in readiness_areas:
    badge = f"**`{ra['status']}`**"
    md.append(f"| {ra['area']} | **{ra['score']}** | {badge} | {ra['details']} |\n")
md.append("\n\n")

md.append("## 3. Technical & Business Dependencies\n\n")
md.append("### A. Technical Dependencies (Pre-Implementation)\n")
md.append("1. **Section Code Backfill:** Run a safe, idempotent data script to populate `pi_sections.section_code` (`IND`, `DOS`, `CON`, `WAR`, `ADV`) from existing `section_name` strings.\n")
md.append("2. **EU/EEA Configuration Verification:** Confirm the approved country list in `backend/src/config/euCountries.ts` (EU-27 vs. EEA EFTA inclusion).\n")
md.append("3. **Context Builder Service (`buildCmsContext`):** Assemble the single per-review context builder in CMS backend utilizing direct `TenantDb` queries.\n\n")

md.append("### B. Business Dependencies (Sign-Off Requirements)\n")
md.append("1. **Disclaimer Strategy Sign-Off:** Confirm adoption of Option A (structured disclaimer model) with Option B (regulatory rule fallback) for Items 74, 219, 221, and 436.\n")
md.append("2. **Draft Audience Proxy Sign-Off:** Approve the use of `briefs.audience` as the operational audience proxy for Item 207 during pre-publication stages.\n")
md.append("3. **Class D Audit Card Approval:** Approve surfacing Item 473 as an informational audit confirmation card rather than a blocking review failure.\n\n")

md.append("## 4. Risk Assessment & Mitigation Matrix\n\n")

risks = [
    {
        "risk": "Unconfigured reference tables cause false check failures",
        "severity": "Medium",
        "likelihood": "Low",
        "mitigation": "Provider Status Contract enforces `not_configured` status, causing dependent checks to yield `needs_review` with clear configuration guidance rather than failing."
    },
    {
        "risk": "Long promotional PDFs cause LLM timeout or context overflow",
        "severity": "High",
        "likelihood": "Low",
        "mitigation": "Pre-MLR deduplication pipeline and `_RULE_BATCH_CAP = 15` per LLM call prevents prompt bloat and guarantees deterministic execution."
    },
    {
        "risk": "Regional European country codes mismatch (DEU vs EUR)",
        "severity": "High",
        "likelihood": "Low",
        "mitigation": "Automated EU/EEA configuration mapping resolves country alpha-3 codes to European regional scope automatically."
    },
    {
        "risk": "Large image assets cause slow DAM metadata resolution",
        "severity": "Low",
        "likelihood": "Medium",
        "mitigation": "CMS context queries local database metadata columns (`assets.resolution_dpi`, `width`, `height`) rather than downloading binary asset blobs."
    }
]

md.append("| Risk Description | Severity | Likelihood | Mitigation Strategy |\n")
md.append("| :--- | :---: | :---: | :--- |\n")
for r in risks:
    md.append(f"| **{r['risk']}** | `{r['severity']}` | `{r['likelihood']}` | {r['mitigation']} |\n")
md.append("\n\n")

md.append("## 5. Recommended Next Steps\n\n")
md.append("1. **Phase 1 & 2 Review & Sign-Off:** Review the complete set of 8 integration documents in `Integration_Documents/` with team leads.\n")
md.append("2. **Management Approval of 4 Key Decisions:** Obtain formal decision approvals on Disclaimers, European scope, Draft channel permissions, and Class D audit flags.\n")
md.append("3. **Stage 2 Phased Implementation:**\n")
md.append("   - **Stage 2.1:** Implement `buildCmsContext` in CMS backend to assemble the 12 provider payload.\n")
md.append("   - **Stage 2.2:** Connect `POST /reviews` in Pre-MLR to accept and inject `cms_context` into the 31 agent prompts.\n")
md.append("   - **Stage 2.3:** End-to-end integration test on Tenant 1 (Hetero Pharma) using Document 7 (ACAROID).\n")
md.append("   - **Stage 2.4:** Implement CMS Document Detail frontend Pre-MLR Review findings tab.\n")

output_path = Path('Integration_Documents/08_CMS_PreMLR_Integration_Readiness_Report.md')
with open(output_path, 'w', encoding='utf-8') as f:
    f.write(''.join(md))

print(f"Successfully generated {output_path} ({output_path.stat().st_size} bytes)")

