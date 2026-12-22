import json
import openpyxl
from pathlib import Path

# Load workbook and registry
wb_path = Path('docs/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx')
reg_path = Path('pre_mlr_review/mlr_backend/agents/checklist_registry.json')

wb = openpyxl.load_workbook(wb_path, data_only=True)
ws = wb['Final 484']

with open(reg_path, 'r', encoding='utf-8') as f:
    reg_data = json.load(f)

reg_map = {item['item_number']: item for item in reg_data['items']}
agent_map = {a['agent_id']: a for a in reg_data['agents']}

# Load Stage 1 verified mapping csv
import csv
with open('docs/cms_item_mapping.csv', 'r', encoding='utf-8') as f:
    csv_reader = csv.DictReader(f)
    csv_map = {int(row['item_number']): row for row in csv_reader}

discussion_items = {
    74: 'Overloaded disclaimer_text: Brand guidelines has single generic disclaimer_text field; Item 74 requires PI availability disclaimer copy.',
    207: 'Channel availability for drafts: Draft materials do not yet have publishing channels linked; briefs.audience must be used as fallback.',
    219: 'Overloaded disclaimer_text: Brand guidelines has single disclaimer_text field; Item 219 requires "Consult your physician" statement.',
    221: 'Overloaded disclaimer_text: Brand guidelines has single disclaimer_text field; Item 221 requires "Do not change medication" warning.',
    290: 'Page count specification: page_count is not an explicit DB column on content_taxonomy or briefs; must be parsed from briefs.specs jsonb or layout analysis.',
    390: 'EUR country code: EMA checks expect EU/EEA regional scope; CMS target_country is ISO alpha-3 (DEU, FRA, etc.). Configuration mapping required.',
    436: 'Overloaded disclaimer_text: Brand guidelines has single disclaimer_text field; Item 436 requires Black box disclaimer copy.',
    443: 'EUR country code: EMA checks expect EU/EEA regional scope; CMS target_country is ISO alpha-3.',
    445: 'EUR country code: EMA checks expect EU/EEA regional scope; CMS target_country is ISO alpha-3.',
    473: 'Class D record-only: Item 473 tracks re-review trigger audit log; no direct material check performed by Pre-MLR agent.'
}

rows_16 = []
for r in range(2, ws.max_row + 1):
    val = ws.cell(row=r, column=6).value
    if val and str(val).strip() == 'CMS':
        ino = int(ws.cell(row=r, column=1).value)
        cat = str(ws.cell(row=r, column=2).value or '').strip()
        req = str(ws.cell(row=r, column=3).value or '').strip()
        cls = str(ws.cell(row=r, column=5).value or '').strip()
        feat = str(ws.cell(row=r, column=14).value or '').replace('\n', ' ').strip()
        screen = str(ws.cell(row=r, column=15).value or '').replace('\n', ' ').strip()
        routes = str(ws.cell(row=r, column=16).value or '').replace('\n', ' ').strip()
        tables = str(ws.cell(row=r, column=18).value or '').replace('\n', ' ').strip()
        how_uses = str(ws.cell(row=r, column=20).value or '').replace('\n', ' ').strip()
        
        reg_item = reg_map[ino]
        aid = reg_item['agent_id']
        atheme = agent_map[aid].get('theme', aid)
        
        csv_row = csv_map.get(ino, {})
        payload_path = csv_row.get('payload_path', '')
        pre_mlr_act = csv_row.get('pre_mlr_action', how_uses)
        dep = csv_row.get('dependency', '')
        prov = csv_row.get('providers', '')
        
        if ino in discussion_items:
            mtype = 'Requires Discussion'
            missing_info = discussion_items[ino]
        elif cls == 'C':
            mtype = 'Exact Match'
            missing_info = 'None (Active record required in CMS)'
        else: # Class A or B
            mtype = 'Partial Match'
            missing_info = 'Requires Material Layout / Vision Extraction' if cls == 'B' else 'Requires CMS Pre-Publish Validator Result'
            
        approach = f'Class {cls}: {pre_mlr_act}'
        remarks = f'Provider: {prov}'
        
        rows_16.append({
            'cms_id': ino,
            'category': cat,
            'requirement': req,
            'feature': feat,
            'screen': screen,
            'req_info': how_uses,
            'db_table': tables,
            'api_endpoint': routes,
            'premlr_id': ino,
            'premlr_agent': f'{aid} ({atheme})',
            'mapping_type': mtype,
            'payload_path': payload_path,
            'missing_info': missing_info,
            'dependency': dep,
            'approach': approach,
            'remarks': remarks
        })

print(f"Total rows assembled: {len(rows_16)}")

# Generate Markdown Document
md = []
md.append("# CMS to Pre-MLR Review: Complete 108 Checklist Items Mapping Analysis\n")
md.append("> **Document Status:** Architectural Analysis & Technical Mapping Specification (Read-Only Planning Phase)\n")
md.append("> **Workspace:** `CMS_dev`\n")
md.append("> **Target Workbook:** `MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx` (Sheet: `Final 484`, `Checked in = CMS`)\n")
md.append("> **Total Scope:** Exactly 108 Checklist Items\n\n")

md.append("## 1. Executive Summary & Objective\n")
md.append("This document provides a comprehensive technical mapping analysis between **Project 1 (CMS)** and **Project 2 (Pre-MLR Review)** for the 108 checklist items designated as `Checked in = CMS` in the master checklist workbook. \n\n")
md.append("Pre-MLR Review is an autonomous pharmaceutical promotional material review engine comprising **57 specialized agents** and **484 developed checks**. Rather than rebuilding checks or hardcoding rules, this analysis defines how existing CMS data assets (prescribing information, claims, brand design rules, terminology dictionaries, regulatory statutes, personas, and creative briefs) are gathered into a structured `cms_context` payload and fed as ground-truth evidence to the existing Pre-MLR review agents.\n\n")

md.append("## 2. Category-Wise Distribution\n")
md.append("The 108 CMS checklist items span all four primary review disciplines:\n\n")
md.append("| Review Category | Checklist Item Count | Percentage of CMS Scope | Primary Validation Focus |\n")
md.append("| :--- | :--- | :--- | :--- |\n")
md.append("| **Regulatory** | **40** | 37.0% | Country-specific statutes, mandatory label sections (IND, DOS, WAR, CON, ADV), black box integration, statutory disclaimers |\n")
md.append("| **Marketing** | **29** | 26.9% | Brand consistency, layout margins/ratios, font sizes, colors, persona resonance, creative brief messaging alignment |\n")
md.append("| **Medical** | **21** | 19.4% | Indication exactness, clinical trial claim tracing, contraindication visibility, fair balance pairings, clinical tone |\n")
md.append("| **Legal** | **18** | 16.7% | Prohibited liability claims ('cures'), trademark usage, image licensing expiry, mandatory legal disclaimers, channel permissions |\n")
md.append("| **TOTAL** | **108** | **100.0%** | **Full CMS Verification Scope** |\n\n")

md.append("### Class Distribution\n")
md.append("- **Class C (Ground-Truth Comparison via LLM): 65 items (60.2%)** — CMS supplies authoritative text (PI section content, approved claims, prohibited terms, brand voice); Pre-MLR LLM evaluates material against it.\n")
md.append("- **Class B (Threshold / Layout / Existence Comparison): 38 items (35.2%)** — CMS supplies quantitative thresholds (font size, safety section %, logo placement) or metadata presence, compared against Pre-MLR layout vision analysis.\n")
md.append("- **Class A (Deterministic Code Checks): 4 items (3.7%)** — CMS pre-publish automated validator rules execute pass/fail deterministically (Items 91, 228, 417, 444).\n")
md.append("- **Class D (Audit Record Only): 1 item (0.9%)** — Item 473 verifies re-review trigger timestamp audit existence.\n\n")

md.append("## 3. CMS Feature-Wise Grouping (12 Modules)\n")
md.append("All 108 checklist items map across 12 distinct functional modules in the CMS:\n\n")
md.append("| # | CMS Feature Module | Item Count | Classes | Primary Database Tables | Key API Endpoints |\n")
md.append("| :- | :--- | :--- | :--- | :--- | :--- |\n")
md.append("| 1 | **Prescribing Information (PI) Documents & Sections** | 26 | Class B: 3, Class C: 23 | `pi_documents`, `pi_sections`, `documents` | `GET /api/admin/reference/pi-documents`, `PATCH /api/documents/:id/pi-link` |\n")
md.append("| 2 | **Brand Design Guidelines** | 20 | Class B: 15, Class C: 5 | `brand_design_guidelines` | `GET/PUT /api/admin/reference/brand-design-guidelines` |\n")
md.append("| 3 | **Regulatory Rules & Compliance Checks** | 14 | Class A: 2, Class C: 12 | `regulatory_rules`, `document_regulatory_checks` | `GET/POST /api/admin/regulatory-rules`, `POST /api/documents/:id/regulatory-checks` |\n")
md.append("| 4 | **Terminology Rules & Controlled Vocabulary** | 14 | Class C: 14 | `terminology_rules` | `GET/POST /api/admin/terminology-rules` |\n")
md.append("| 5 | **Document Metadata & Content Taxonomy** | 8 | Class B: 8 | `documents`, `content_taxonomy`, `stages` | `GET /api/documents/:id`, `GET /api/content-types` |\n")
md.append("| 6 | **Creative Briefs & Campaigns** | 9 | Class B: 3, Class C: 6 | `briefs`, `campaigns` | `GET /api/briefs/:id`, `GET /api/campaigns/:id` |\n")
md.append("| 7 | **Claims Library & Fair Balance Pairings** | 6 | Class B: 3, Class C: 3 | `claims`, `document_claims`, `claim_references`, `claim_pairings` | `GET /api/admin/claims`, `GET /api/documents/:id/claims` |\n")
md.append("| 8 | **Digital Asset Management (DAM) & Rights** | 5 | Class A: 1, Class B: 4 | `assets`, `asset_rights`, `asset_captions` | `GET /api/dam/assets/:id/rights`, `GET /api/dam/assets/:id/captions` |\n")
md.append("| 9 | **HCP Personas** | 4 | Class C: 4 | `hcp_personas` | `GET /api/admin/personas`, `GET /api/briefs/personas` |\n")
md.append("| 10 | **Brand Voice Guidelines** | 3 | Class C: 3 | `brand_voice_guidelines` | `GET/PUT /api/admin/reference/brand-voice-guidelines` |\n")
md.append("| 11 | **Document Lifecycle & Re-Review Records** | 2 | Class A: 1, Class D: 1 | `documents`, `document_translations` | `POST /api/documents/:id/publish/validate` |\n")
md.append("| 12 | **Publishing Channels & Distribution Limits** | 1 | Class B: 1 | `publishing_channels` | `GET /api/admin/publishing-channels` |\n")
md.append("| | **Total** | **108** | | | |\n\n")

md.append("## 4. Mapping Coverage Summary\n\n")
md.append("| Mapping Status | Count | Percentage | Description |\n")
md.append("| :--- | :--- | :--- | :--- |\n")
md.append("| **Exact Match** | **59** | 54.6% | CMS provides complete, direct ground-truth text or rule data directly consumed by Pre-MLR LLM agents without transformation. |\n")
md.append("| **Partial Match** | **39** | 36.1% | CMS provides numeric thresholds, metadata codes, or validator results that Pre-MLR combines with visual layout/bounding-box analysis. |\n")
md.append("| **Requires Discussion** | **10** | 9.3% | Architectural edge cases: overloaded disclaimer text, EU regional code resolution, draft publishing channel timing, and Class D audit flags. |\n")
md.append("| **No Match Found** | **0** | 0.0% | Zero unmapped items. All 108 CMS items correspond 1:1 with existing checks across 31 Pre-MLR specialized agents. |\n")
md.append("| **TOTAL** | **108** | **100.0%** | |\n\n")

md.append("## 5. Main 16-Column Mapping Table (All 108 Items)\n\n")
md.append("Below is the exhaustive, item-by-item technical mapping for all 108 checklist items.\n\n")

headers = [
    "CMS ID", "Category", "CMS Checklist Requirement", "CMS Feature Name", 
    "CMS Screen / Page", "Required CMS Information", "CMS Database Table", 
    "CMS API Endpoint", "Pre-MLR Check ID", "Pre-MLR Agent", "Mapping Type", 
    "Payload Path (cms_context)", "Missing Information / Gap", "Dependency", 
    "Proposed Mapping Approach", "Remarks"
]

md.append("| " + " | ".join(headers) + " |\n")
md.append("| " + " | ".join([":---" for _ in headers]) + " |\n")

for row in rows_16:
    # Escape pipe characters in fields to prevent markdown table breakage
    def clean(val):
        return str(val).replace("|", "\\|").replace("\n", " ").strip()
    
    line = [
        str(row['cms_id']),
        clean(row['category']),
        clean(row['requirement']),
        clean(row['feature']),
        clean(row['screen']),
        clean(row['req_info']),
        clean(row['db_table']),
        clean(row['api_endpoint']),
        str(row['premlr_id']),
        clean(row['premlr_agent']),
        clean(row['mapping_type']),
        f"`{clean(row['payload_path'])}`",
        clean(row['missing_info']),
        clean(row['dependency']),
        clean(row['approach']),
        clean(row['remarks'])
    ]
    md.append("| " + " | ".join(line) + " |\n")

md.append("\n\n## 6. Detailed CMS Information Required by Feature\n\n")

feature_details = [
    {
        "name": "1. Prescribing Information (PI) Documents & Sections",
        "items": "26 items (1, 2, 3, 4, 8, 26, 29, 45, 46, 75, 83, 90, 123, 381, 382, 383, 384, 385, 386, 387, 388, 389, 437, 439, 440, 442)",
        "screen": "Administration console > Reference Data > PI Documents (/app/admin/reference/pi-documents) and Document detail > Details tab > PI link card.",
        "tables": "`pi_documents` (id, brand_id, country_code, version, status, effective_date), `pi_sections` (id, pi_document_id, section_code, section_name, content, ordinal), `documents.pi_document_id`",
        "apis": "`GET/POST/PATCH /api/admin/reference/pi-documents`, `PATCH /api/documents/:id/pi-link`",
        "agents": "`MED-G01`, `MED-G03`, `MED-G05`, `REG-G02`, `REG-G11`, `REG-R-CLINICAL-CLAIMS`",
        "info_needed": "Approved statutory text for label sections: IND (Indication), DOS (Dosage & Administration), CON (Contraindications), WAR (Warnings & Precautions), ADV (Adverse Reactions), CLIN (Clinical Pharmacology), STOR (Storage).",
        "data_availability": "Verified active in database. The PI document for ACAROID (magnesium-150, IND) exists in `sciagencms_copy`.",
        "limitations": "Existing database records in `pi_sections` contain `section_name` but historically had NULL `section_code`. Section codes must be populated (IND, DOS, CON, etc.) to allow automated matching."
    },
    {
        "name": "2. Brand Design Guidelines",
        "items": "20 items (28, 74, 77, 219, 221, 275, 276, 277, 278, 279, 309, 311, 312, 313, 321, 322, 323, 324, 325, 436)",
        "screen": "Administration console > Reference Data > Brand Design Guidelines (/app/admin/reference/brand-design-guidelines).",
        "tables": "`brand_design_guidelines` (brand_id, primary_color, secondary_colors, primary_font, fallback_fonts, min_headline_pt, min_body_pt, min_footnote_pt, logo_clearance_mm, approved_logo_placements, margin_top_mm, margin_bottom_mm, margin_left_mm, margin_right_mm, safety_section_min_pct, disclaimer_text)",
        "apis": "`GET/PUT /api/admin/reference/brand-design-guidelines`",
        "agents": "`MKT-G01`, `MKT-R-DESIGN-PRODUCTION`, `MKT-R-BRAND-CREATIVE`, `LEG-R-DISCLAIMERS-CONTRACT`, `REG-G15`, `REG-R-AUDIENCE-DISCLAIMER`",
        "info_needed": "Quantitative layout thresholds: minimum safety section area % (e.g. 20%), font sizes (pt), logo placement constraints, margin clearances (mm), and brand disclaimer text.",
        "data_availability": "Table exists and is actively queried by brand administration screens.",
        "limitations": "Overloaded `disclaimer_text` column: The table currently holds a single text column for disclaimers. Four different checklist items (74, 219, 221, 436) expect distinct legal statements (PI link, physician consult, medication change, boxed warning)."
    },
    {
        "name": "3. Regulatory Rules & Country Compliance Checks",
        "items": "14 items (91, 92, 390, 401, 402, 417, 443, 444, 445, 446, 447, 448, 449, 450)",
        "screen": "Administration console > Regulatory Rules (/app/admin/regulatory-rules) and Document detail > Regulatory tab.",
        "tables": "`regulatory_rules` (country_code, rule_code, rule_name, rule_category, statutory_citation, description, check_method, is_mandatory, is_active), `document_regulatory_checks`",
        "apis": "`GET/POST/PATCH /api/admin/regulatory-rules`, `POST /api/documents/:id/regulatory-checks`",
        "agents": "`REG-G08`, `REG-G09`, `REG-R-JURISDICTION`, `MED-G11`",
        "info_needed": "Statutory requirements, advertising restrictions, mandatory statements per target market (FDA US, EMA Europe, PMDA Japan, ANVISA Brazil, CDSCO India).",
        "data_availability": "Full rule engine implemented in `backend/src/services/compliance/regulatory-engine.ts`.",
        "limitations": "Country code resolution: European checks (Items 390, 443, 445) reference 'EUR', whereas CMS documents use specific ISO alpha-3 country codes (e.g. DEU, FRA, ESP). Handled via EU country configuration list."
    },
    {
        "name": "4. Terminology Rules & Controlled Vocabulary",
        "items": "14 items (126, 136, 139, 140, 141, 142, 144, 148, 149, 169, 172, 317, 318, 320)",
        "screen": "Administration console > Terminology Rules (/app/admin/terminology-rules).",
        "tables": "`terminology_rules` (brand_id, country_code, language, term, term_type, replacement_term, category, reason, severity, is_active)",
        "apis": "`GET/POST/PATCH/DELETE /api/admin/terminology-rules`",
        "agents": "`LEG-G01`, `LEG-G02`, `LEG-G04`, `LEG-R-FTC-ADVERTISING`, `MED-R-QUALITY-WORKFLOW`, `MKT-R-BRAND-CREATIVE`",
        "info_needed": "Prohibited marketing terms (e.g., 'cure', 'guaranteed', 'risk-free'), preferred clinical replacements, mandatory trademark notations (® / ™), and comparative claim boundaries.",
        "data_availability": "Fully available via `services/terminologyRules.ts` (`loadEffectiveTerminology`).",
        "limitations": "None. Prohibited and preferred terms are loaded per brand, country, and language."
    },
    {
        "name": "5. Document Metadata & Content Taxonomy",
        "items": "8 items (286, 332, 403, 404, 405, 406, 407, 408)",
        "screen": "Documents > New Document (/app/documents/new) and Document detail > Details tab (/app/documents/:id).",
        "tables": "`documents` (id, title, target_country, countries_json, languages_json, campaign_id, current_stage_id), `content_taxonomy` (type_code, display_name), `stages`",
        "apis": "`GET/PATCH /api/documents/:id`, `GET /api/content-types`",
        "agents": "`MKT-R-CHANNEL-CAMPAIGN`, `REG-R-JURISDICTION`",
        "info_needed": "Target audience classification (HCP vs DTC), intended target country/countries, language locale, content type category (Detail Aid, Leave Behind, Email, Website), and campaign association.",
        "data_availability": "Active and populated for all documents in CMS.",
        "limitations": "Content taxonomy defines document type; physical page limits or digital dimensions live in brief specs."
    },
    {
        "name": "6. Creative Briefs & Campaigns",
        "items": "9 items (283, 284, 285, 287, 288, 289, 290, 342, 345)",
        "screen": "Briefs (/app/briefs) > Brief detail / wizard (/app/briefs/:id) and Campaigns (/app/campaigns).",
        "tables": "`briefs` (id, campaign_id, resulting_document_id, audience, key_messages, creative_direction, specs), `campaigns` (id, name, description, objective)",
        "apis": "`GET/POST/PATCH /api/briefs/:id`, `GET/PATCH /api/campaigns/:id`",
        "agents": "`MKT-G03`, `MKT-R-AUDIENCE-TONE`, `MKT-R-BRAND-CREATIVE`, `MKT-R-CHANNEL-CAMPAIGN`",
        "info_needed": "Approved core marketing messaging pillars (Key Messages KM-1..5), target audience segmentation, campaign objectives, brand positioning, and format specifications (page limits, fold layout).",
        "data_availability": "Full brief creation wizard and campaign linking active.",
        "limitations": "Data structure: `specs` and `key_messages` are stored as unstructured JSONB objects. Document linking occurs via `resulting_document_id` or `documents.campaign_id`."
    },
    {
        "name": "7. Claims Library & Fair Balance Pairings",
        "items": "6 items (8, 9, 29, 79, 90, 281)",
        "screen": "Administration console > Claims (/app/admin/claims) and Document detail > Claims tab.",
        "tables": "`claims` (id, brand_id, claim_text, claim_type, approval_status), `document_claims` (document_id, claim_id), `claim_references` (claim_id, ref_document_id, citation_text), `claim_pairings` (efficacy_claim_id, safety_claim_id)",
        "apis": "`GET/POST/PUT /api/admin/claims`, `GET/POST /api/documents/:id/claims`",
        "agents": "`MED-G01`, `MED-G02`, `MED-G03`, `MKT-R-BRAND-CREATIVE`",
        "info_needed": "Approved efficacy and clinical claims, traceable citations to published clinical trials, and mandatory Fair Balance efficacy-to-safety claim pairings.",
        "data_availability": "Fully implemented with complete approval lifecycle in `backend/src/services/claimLibrary.ts` and `fairBalance.ts`.",
        "limitations": "Claims must be linked to the specific document via the Claims tab to be evaluated in document context."
    },
    {
        "name": "8. Digital Asset Management (DAM) & Rights",
        "items": "5 items (228, 314, 315, 335, 336)",
        "screen": "Asset Library (/app/dam/assets) > Asset detail > Rights & Captions panels.",
        "tables": "`assets` (id, mime_type, file_size_bytes, width, height, resolution_dpi, alt_text), `asset_rights` (license_type, license_expiry_date, model_release_status, patient_consent_status), `asset_captions` (caption_text)",
        "apis": "`GET/POST /api/dam/assets/:id/rights`, `GET/POST /api/dam/assets/:id/captions`, `POST /api/documents/:id/publish/validate`",
        "agents": "`LEG-R-DISCLAIMERS-CONTRACT`, `MKT-R-DESIGN-PRODUCTION`, `LEG-R-DIGITAL-RECORDS`",
        "info_needed": "Asset resolution (300 DPI for print, 72/150 DPI for digital), image dimensions, accessibility alt text, screen reader captions, and license expiry dates.",
        "data_availability": "Full DAM schema and automated rights validator active in `services/publishing/publish-validator.ts`.",
        "limitations": "Connecting embedded PDF raster images back to DAM asset IDs requires visual hashing or explicit document-asset attachment metadata."
    },
    {
        "name": "9. HCP Personas",
        "items": "4 items (94, 95, 280, 341)",
        "screen": "Administration console > Personas (/app/admin/personas) and Briefs > Personas selector.",
        "tables": "`hcp_personas` (id, brand_id, specialty, sub_specialty, clinical_depth, preferred_tone, terminology_level, content_preferences)",
        "apis": "`GET/POST/PATCH /api/admin/personas`, `GET /api/briefs/personas`",
        "agents": "`MED-R-PRESENTATION`, `MKT-R-AUDIENCE-TONE`",
        "info_needed": "Target medical specialty, expected clinical depth (primary care vs specialist), preferred tone, and terminology complexity level.",
        "data_availability": "Implemented and used by AI content generation services (`backend/src/services/ai/personas.ts`).",
        "limitations": "Document links to persona through linked Brief. If document was uploaded without a Brief, persona is empty and evaluation falls back to document target audience."
    },
    {
        "name": "10. Brand Voice Guidelines",
        "items": "3 items (282, 316, 319)",
        "screen": "Administration console > Reference Data > Brand Voice Guidelines (/app/admin/reference/brand-voice-guidelines).",
        "tables": "`brand_voice_guidelines` (brand_id, tone_description, benchmark_sample_text, preferred_terms, prohibited_terms)",
        "apis": "`GET/PUT /api/admin/reference/brand-voice-guidelines`",
        "agents": "`MKT-R-BRAND-CREATIVE`, `MKT-R-AUDIENCE-TONE`",
        "info_needed": "Authorized brand personality attributes (e.g. authoritative, compassionate, innovative), messaging pillars, and benchmark copy examples.",
        "data_availability": "Active table and service in `backend/src/services/brandVoiceScoring.ts`.",
        "limitations": "Brand voice guidelines are configured per brand; requires active `brand_id` on the promotional document."
    },
    {
        "name": "11. Document Lifecycle & Re-Review Records",
        "items": "2 items (471, 473)",
        "screen": "Document detail (banner / warning flag when linked PI changes) and Document list filter.",
        "tables": "`documents` (needs_re_review, re_review_reason, needs_pi_rereview_since), `document_translations` (translation_status, country_code)",
        "apis": "`POST /api/documents/:id/publish/validate`",
        "agents": "`REG-R-JURISDICTION`, `REG-R-CLINICAL-CLAIMS`",
        "info_needed": "Re-review trigger flags, PI revision timestamps, and multi-country approved translation coverage records.",
        "data_availability": "Class A translation validator exists in `publish-validator.ts`. Item 473 audit timestamp exists in `documents`.",
        "limitations": "Item 473 is a Class D audit record check rather than a content analysis check."
    },
    {
        "name": "12. Publishing Channels & Distribution Limits",
        "items": "1 item (207)",
        "screen": "Administration console > Publishing Channels (/app/admin/publishing-channels) and Publishing > Publish Content.",
        "tables": "`publishing_channels` (id, channel_name, channel_type, config)",
        "apis": "`GET/POST /api/admin/publishing-channels`, `GET /api/documents/:id/publish/available-channels`",
        "agents": "`LEG-R-HEALTHCARE`",
        "info_needed": "Intended audience restriction of the destination channel (Prescriber Only vs General Public / Non-Prescriber).",
        "data_availability": "Table exists with channel type classification (`hcp_portal`, `email`, `public_web`).",
        "limitations": "Draft documents in early MLR stages do not have attached publishing channels yet. Item 207 must fall back to evaluating `briefs.audience`."
    }
]

for fd in feature_details:
    md.append(f"### {fd['name']}\n")
    md.append(f"- **Scope:** {fd['items']}\n")
    md.append(f"- **Screen / Navigation:** {fd['screen']}\n")
    md.append(f"- **Database Tables & Columns:** `{fd['tables']}`\n")
    md.append(f"- **API Endpoints:** `{fd['apis']}`\n")
    md.append(f"- **Target Pre-MLR Agents:** {fd['agents']}\n")
    md.append(f"- **Required CMS Information:** {fd['info_needed']}\n")
    md.append(f"- **Existing Data Availability:** {fd['data_availability']}\n")
    md.append(f"- **Technical Limitations / Gaps:** {fd['limitations']}\n\n")

md.append("## 7. Existing CMS Features and Data Availability Audit\n\n")
md.append("A thorough code and database inspection of the `CMS_dev` environment was conducted to confirm reality versus theoretical documentation:\n\n")
md.append("1. **Backend Service Infrastructure**:\n")
md.append("   - `backend/src/services/ai/document-context.ts` (`buildDocumentContext`) provides an existing multi-entity assembly service currently used by AI Assistant Chat. It queries documents, PI sections, claims, terminology, and annotations.\n")
md.append("   - `backend/src/services/publishing/publish-validator.ts` executes deterministic release checks (license expiry, translation status, PI re-review flag).\n")
md.append("   - `backend/src/services/compliance/regulatory-engine.ts` executes automated country checks against statutory rules.\n")
md.append("   - `backend/src/services/compliance/providerContract.ts` implements the unified 4-status provider contract (`configured`, `partially_configured`, `not_configured`, `feature_unavailable`) and table detector.\n\n")

md.append("2. **Database Verification (Tenant 1, Hetero Pharma)**:\n")
md.append("   - The PostgreSQL database (`sciagencms_copy`) on localhost:5432 was queried directly.\n")
md.append("   - Document 7 (`magnesium-150`, IND, Brand 2 ACAROID) has active records across `documents`, `pi_documents`, `pi_sections`, and `regulatory_rules`.\n")
md.append("   - `content_taxonomy` contains standard document types (Detail Aid, Leave Behind, Approved Email, Web Banner).\n")
md.append("   - `brand_design_guidelines` table exists and contains layout parameter columns.\n\n")

md.append("## 8. Missing Information, Gaps, and Dependencies\n\n")
md.append("The inspection identified 5 concrete technical dependencies and gaps:\n\n")
md.append("1. **PI Section Code Normalization (`section_code`)**:\n")
md.append("   - *Observation:* Historical rows in `pi_sections` contain descriptive names (`section_name = 'Indications and Usage'`) but NULL `section_code`.\n")
md.append("   - *Dependency:* Pre-MLR checks (Items 1-4, 26, 45, 83, 381-389) rely on normalized codes (`IND`, `DOS`, `CON`, `WAR`, `ADV`).\n")
md.append("   - *Remediation:* A migration or backfill mapping `section_name` to `section_code` is required before these checks can resolve sections automatically.\n\n")

md.append("2. **Brand Guidelines Disclaimer Overloading**:\n")
md.append("   - *Observation:* `brand_design_guidelines` contains a single `disclaimer_text` column.\n")
md.append("   - *Impact:* Items 74 (PI availability disclaimer), 219 (Physician consult statement), 221 (Medication change warning), and 436 (Black box disclaimer) all compete for this single column.\n")
md.append("   - *Remediation:* Either split into typed disclaimers in a child table or structure `disclaimer_text` as a JSON map of disclaimer types.\n\n")

md.append("3. **Page Count Specification (`page_count`)**:\n")
md.append("   - *Observation:* Item 290 checks document page count against content taxonomy or brief limits. However, neither `content_taxonomy` nor `briefs` has an explicit `page_count` column.\n")
md.append("   - *Impact:* Page limits exist only inside `briefs.specs` JSON (e.g. `{\"page_limit\": 12}`).\n")
md.append("   - *Remediation:* Pre-MLR context builder must parse `specs ->> 'page_limit'` or fall back to layout analysis.\n\n")

md.append("4. **European Regional Jurisdiction (`EUR`)**:\n")
md.append("   - *Observation:* Regulatory checks 390, 443, 445 target the European Union (EMA), but CMS stores ISO alpha-3 country codes (`DEU`, `FRA`, `ESP`).\n")
md.append("   - *Remediation:* Addressed via EU configuration (`backend/src/config/euCountries.ts` and `pre_mlr_review/config/eu_countries.json`). If target country is in EU-27, European EMA checks automatically trigger.\n\n")

md.append("5. **Channel Linking Timing for Draft Materials (Item 207)**:\n")
md.append("   - *Observation:* Item 207 checks whether material is available to non-prescribers. Publishing channels are only selected during final publish approval, not during draft authoring.\n")
md.append("   - *Remediation:* In draft stages, Item 207 must evaluate `briefs.audience` (`HCP` vs `DTC` / `Patient`) as a proxy for channel permissions.\n\n")

md.append("## 9. Proposed CMS-to-Pre-MLR Integration Information Flow\n\n")
md.append("The end-to-end integration flow operates in 8 sequential stages:\n\n")
md.append("```mermaid\n")
md.append("sequenceDiagram\n")
md.append("    autonumber\n")
md.append("    actor User as MLR Reviewer / Author\n")
md.append("    participant UI as CMS Frontend (/app/documents/:id)\n")
md.append("    participant Route as CMS Backend Routes\n")
md.append("    participant Context as CMS Context Builder (buildCmsContext)\n")
md.append("    participant DB as CMS PostgreSQL Database\n")
md.append("    participant PreMLR as Pre-MLR Review Engine (POST /api/mlr/review)\n")
md.append("    participant Agents as 31 Pre-MLR Specialized Agents\n\n")
md.append("    User->>UI: Clicks 'Run Pre-MLR Review' on Document Detail\n")
md.append("    UI->>Route: POST /api/documents/:id/premlr-review\n")
md.append("    Route->>Context: Call buildCmsContext(documentId, tenantId)\n")
md.append("    Context->>DB: Query 12 Providers (PI, Claims, Brand, Terminology, Rules, DAM, Briefs)\n")
md.append("    DB-->>Context: Return entity records & metadata\n")
md.append("    Context->>Route: Assemble cms_context payload (validated by cms_context.schema.json)\n")
md.append("    Route->>PreMLR: POST /api/mlr/review (promotional_pdf + cms_context)\n")
md.append("    PreMLR->>Agents: Dispatch 108 checks across 31 agents using cms_context ground truth\n")
md.append("    Agents-->>PreMLR: Return findings, confidence scores, and citation matches\n")
md.append("    PreMLR-->>Route: Return structured review results JSON (passed, failed, needs_review)\n")
md.append("    Route-->>UI: Deliver review summary & findings breakdown\n")
md.append("    UI-->>User: Display interactive Pre-MLR Compliance Report tab\n")
md.append("```\n\n")

md.append("### Integration Flow Stage Details\n")
md.append("1. **Trigger:** User initiates review from the CMS Document Detail screen (`/app/documents/:id`).\n")
md.append("2. **Document Identification:** CMS identifies `document_id`, `brand_id`, `target_country`, `languages_json`, and attached file.\n")
md.append("3. **Context Gathering:** CMS backend invokes `buildCmsContext()` once per review, querying the 12 modular providers using direct database connections.\n")
md.append("4. **Provider Status Contract:** Each provider returns one of four statuses: `configured`, `partially_configured`, `not_configured`, or `feature_unavailable`. If a feature is not configured, dependent checks return `needs_review` rather than failing.\n")
md.append("5. **Payload Serialization:** CMS serializes the context into a validated JSON payload conforming to `cms_context.schema.json`.\n")
md.append("6. **Pre-MLR Execution:** Pre-MLR's dispatcher maps the 108 checks to its 31 specialized agents, injecting the CMS ground-truth evidence directly into agent system prompts.\n")
md.append("7. **Finding Generation:** Pre-MLR agents evaluate the draft content and return standardized findings with exact citations, severity, and status.\n")
md.append("8. **CMS Presentation:** Findings are saved to `mlr_check_results` and rendered in the CMS UI for reviewer sign-off.\n\n")

md.append("## 10. Key Questions and Decisions Requiring Discussion\n\n")
md.append("Before proceeding to Phase 2 implementation, the team and management must resolve the following 4 decisions:\n\n")
md.append("### Decision 1: Overloaded `disclaimer_text` in Brand Design Guidelines\n")
md.append("- **Context:** Table `brand_design_guidelines` has a single `disclaimer_text` column. Items 74, 219, 221, and 436 require four different statements (PI link, physician consult, medication change, boxed warning).\n")
md.append("- **Option A (Recommended):** Upgrade `disclaimer_text` to support structured JSON or add a child table `brand_disclaimers (brand_id, disclaimer_type, content)`.\n")
md.append("- **Option B:** Keep single text column as a fallback and use regulatory rules table for specific statutory disclaimers.\n\n")

md.append("### Decision 2: European Union Regional Scope (`EUR` vs ISO Alpha-3)\n")
md.append("- **Context:** Items 390, 443, 445 target EMA regulations. Documents in CMS use country codes like `DEU`, `FRA`, `ESP`.\n")
md.append("- **Option A (Recommended):** Use configuration-driven EU/EEA country code lookup (`backend/src/config/euCountries.ts`). Any document targeting an EU member state automatically triggers EMA European checks.\n")
md.append("- **Option B:** Require users to explicitly select 'EUR' as an additional target country in the document wizard.\n\n")

md.append("### Decision 3: Non-Prescriber Material Channel Verification (Item 207)\n")
md.append("- **Context:** Item 207 checks whether promotional material is available to non-prescribers. In draft stages, publishing channels are not yet assigned.\n")
md.append("- **Option A (Recommended):** Evaluate `briefs.audience` during draft review stages. If `audience` is 'HCP', non-prescriber checks pass with caution. If published, verify channel configuration.\n")
md.append("- **Option B:** Mark Item 207 as `needs_review` during draft review, resolving only at final publication gate.\n\n")

md.append("### Decision 4: Class D Audit Records vs Content Verification (Item 473)\n")
md.append("- **Context:** Item 473 ('If Dear HCP letter issued: Is all material updated?') tracks a re-review timestamp trigger in CMS metadata, not a visual content check.\n")
md.append("- **Option A (Recommended):** Surface Item 473 in the review UI as an informational audit card displaying `needs_pi_rereview_since` without failing content review.\n")
md.append("- **Option B:** Require an explicit reviewer checkbox confirmation in the UI before document approval.\n\n")

output_path = Path(r'C:\Users\Asus\.gemini\antigravity\brain\00c181f7-7850-4095-b10e-d43c8327894d\CMS_PreMLR_108_Checklist_Mapping_Analysis.md')
with open(output_path, 'w', encoding='utf-8') as f:
    f.write(''.join(md))

print(f"Successfully generated analysis artifact at: {output_path}")
print(f"File size: {output_path.stat().st_size} bytes")

