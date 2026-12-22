from pathlib import Path

md = []
md.append("# 07: CMS–Pre-MLR Business Decisions & Architectural Gaps\n")
md.append("> **Document Reference:** `Integration_Documents/07_CMS_PreMLR_Business_Decisions_and_Gaps.md`  \n")
md.append("> **Purpose:** In-depth analysis of the 4 core business decisions and technical gaps identified during mapping validation, including options, trade-offs, and actionable recommendations.  \n")
md.append("> **Status:** Open for Team & Management Approval (Read-Only Planning Phase).  \n\n")

md.append("## 1. Executive Summary\n")
md.append("During the rigorous item-by-item validation of the 108 CMS checklist items, 10 items (9.3%) were identified that require strategic business or architectural decisions before Phase 2 implementation. These 10 items group into **4 primary architectural decisions**, alongside **3 technical schema gaps**. This document details each item, evaluates viable options, and provides a clear recommendation.\n\n")

md.append("## 2. In-Depth Analysis of the 4 Core Business Decisions\n\n")

decisions = [
    {
        "num": "1",
        "title": "Disclaimer Information Storage & Overloading",
        "checks": "Items 74, 219, 221, 436 (Medical, Legal, Regulatory)",
        "cms_behavior": "Table `brand_design_guidelines` contains a single string column `disclaimer_text` (currently storing a generic notice like 'Please see accompanying Full Prescribing Information including Boxed Warning').",
        "premlr_req": "Pre-MLR has four specialized checklist checks requiring distinctly different legal copy:\n"
                      "- **Item 74 (Medical):** Prescribing information availability notice (e.g. 'Full PI available at URL / QR code').\n"
                      "- **Item 219 (Legal):** Mandatory DTC physician consult notice ('Consult your physician before changing treatment').\n"
                      "- **Item 221 (Legal):** Severe medication modification warning ('Do not discontinue medication without consulting a doctor').\n"
                      "- **Item 436 (Regulatory):** Statutory boxed warning prominence disclaimer.",
        "gap": "A single text field cannot reliably store 4 distinct statements. If a single generic disclaimer is sent to all 4 checks, items expecting specialized phrasing will fail or flag 'needs_review'.",
        "options": [
            {
                "opt": "Option A (Recommended): Upgrade `disclaimer_text` to Structured JSON or Child Table",
                "desc": "Upgrade the CMS schema or payload to support typed disclaimers: `{\"pi_availability\": \"...\", \"consult_physician\": \"...\", \"medication_warning\": \"...\", \"boxed_warning\": \"...\"}`.",
                "pros": "Clean, scalable, provides exact ground truth for each specialized check.",
                "cons": "Requires a minor schema update or CMS UI form update to enter typed disclaimers."
            },
            {
                "opt": "Option B: Use `regulatory_rules` for Statutory Disclaimers",
                "desc": "Keep `disclaimer_text` for general brand copy, and store Items 74, 219, 221, and 436 as statutory rules in `regulatory_rules` under rule categories `disclaimer` and `fair_balance`.",
                "pros": "Zero schema changes required; `regulatory_rules` table already supports rule categories.",
                "cons": "Brand managers must configure disclaimers in the Regulatory Rules screen rather than Brand Guidelines."
            }
        ],
        "recommendation": "Adopt **Option A** for the long term, using **Option B** as an immediate zero-migration bridge in Phase 2.",
        "approval": "Yes (Requires Business Analyst & Brand Compliance Lead sign-off)."
    },
    {
        "num": "2",
        "title": "European Union Regional Scope Resolution (EUR vs. ISO Alpha-3)",
        "checks": "Items 390, 443, 445 (Regulatory)",
        "cms_behavior": "CMS promotional documents store destination countries as individual ISO alpha-3 country codes (e.g. `DEU`, `FRA`, `ESP`, `ITA`) in `documents.target_country` and `documents.countries_json`.",
        "premlr_req": "Pre-MLR checks 390, 443, and 445 validate compliance with European regional statutory frameworks (EMA regulations, EFPIA Code). They expect to trigger when the material is distributed in Europe.",
        "gap": "A direct string comparison between `target_country` ('DEU') and European check rule criteria ('EUR' / 'EMA') will not match, causing European checks to be skipped erroneously.",
        "options": [
            {
                "opt": "Option A (Recommended): Configuration-Driven EU/EEA Member State Mapping",
                "desc": "Implement configuration mapping (`backend/src/config/euCountries.ts` and `pre_mlr_review/config/eu_countries.json`). If a document's target country is within the EU-27 or EEA EFTA list, CMS automatically tags the context with regional scope `EUR`.",
                "pros": "Completely automatic; zero user overhead; seamless compliance for European multi-country launches.",
                "cons": "Requires maintaining the EU country list (already implemented and tested in Stage 1)."
            },
            {
                "opt": "Option B: Require Explicit 'EUR' Selection in Document Wizard",
                "desc": "Require authors creating promotional documents to explicitly select 'EUR (European Union)' in the country selector.",
                "pros": "No automatic mapping logic required.",
                "cons": "High human error rate; authors frequently select their local country ('DEU') and forget the regional 'EUR' tag."
            }
        ],
        "recommendation": "Adopt **Option A**. The configuration-driven EU mapper is already verified and tested.",
        "approval": "Yes (Requires Regulatory Affairs confirmation on whether EEA/EFTA countries like Norway/Iceland are included)."
    },
    {
        "num": "3",
        "title": "Non-Prescriber Material Channel Verification in Draft Stages",
        "checks": "Item 207 (Legal)",
        "cms_behavior": "Publishing channels (e.g. `hcp_portal`, `crm_approved_email`, `public_website`) are selected during the final publication approval workflow, not during initial authoring or draft review.",
        "premlr_req": "Item 207 ('Is material available to non-prescribers?') checks whether materials containing restricted promotional messaging are accessible to audiences other than prescribing physicians.",
        "gap": "During early draft review stages (e.g. Stage 2 'Draft Authoring' or Stage 3 'Medical Review'), `publishing_channels` are not yet linked to the document.",
        "options": [
            {
                "opt": "Option A (Recommended): Phased Fallback via `briefs.audience` and `documents.audience_type`",
                "desc": "During draft stages, evaluate the intended audience from `briefs.audience` and `documents.audience_type`. If marked 'HCP Only', non-prescriber checks pass. At final publication gate, verify the actual selected channel.",
                "pros": "Supports early-stage draft review without blocking authoring workflows.",
                "cons": "Relies on brief metadata accuracy until publication."
            },
            {
                "opt": "Option B: Mark as `needs_review` During Draft Stages",
                "desc": "Item 207 returns `needs_review` on all draft materials, resolving to pass/fail only at final publish gate.",
                "pros": "Strictly prevents accidental release.",
                "cons": "Creates persistent reviewer warnings during draft phases."
            }
        ],
        "recommendation": "Adopt **Option A**. Enables actionable pre-review during content drafting while retaining publish-gate protection.",
        "approval": "Yes (Requires Legal & Compliance approval)."
    },
    {
        "num": "4",
        "title": "PI Re-Review Audit Records vs. Content Review (Class D)",
        "checks": "Item 473 (Regulatory)",
        "cms_behavior": "When an administrator updates a PI document, CMS sets `needs_re_review = true` and records a timestamp in `needs_pi_rereview_since` across all linked promotional documents.",
        "premlr_req": "Item 473 ('If Dear HCP letter issued: Is all material updated?') verifies that promotional materials have undergone required re-review following a label revision.",
        "gap": "Item 473 is a Class D record-only check. It is not an LLM content check of PDF copy, but an audit verification of CMS lifecycle state.",
        "options": [
            {
                "opt": "Option A (Recommended): Surface as an Informational Audit Card in Pre-MLR UI",
                "desc": "Pre-MLR reports Item 473 as an informational audit confirmation displaying `needs_pi_rereview_since` timestamp, without failing content review.",
                "pros": "Accurately represents the operational reality; provides complete audit trail without false content failures.",
                "cons": "Requires UI distinct badge styling for audit records."
            },
            {
                "opt": "Option B: Evaluate as Pass/Fail Based on `needs_re_review` Flag",
                "desc": "If `needs_re_review = true`, Item 473 fails automatically.",
                "pros": "Enforces strict document re-review gating.",
                "cons": "Prevents draft review completion while the document is actively being amended."
            }
        ],
        "recommendation": "Adopt **Option A**. Provide clear audit visibility to the reviewer without impeding draft evaluation.",
        "approval": "Yes (Requires Quality Assurance & Regulatory Operations approval)."
    }
]

for d in decisions:
    md.append(f"### Decision {d['num']}: {d['title']}\n")
    md.append(f"- **Impacted Checklist Items:** {d['checks']}\n")
    md.append(f"- **Current CMS Reality:** {d['cms_behavior']}\n")
    md.append(f"- **Pre-MLR Requirement:**\n{d['premlr_req']}\n")
    md.append(f"- **Identified Gap:** {d['gap']}\n\n")
    md.append("**Evaluation of Options:**\n\n")
    for opt in d['options']:
        md.append(f"#### {opt['opt']}\n")
        md.append(f"- *Description:* {opt['desc']}\n")
        md.append(f"- *Advantages:* {opt['pros']}\n")
        md.append(f"- *Disadvantages:* {opt['cons']}\n\n")
    md.append(f"- **Recommended Approach:** {d['recommendation']}\n")
    md.append(f"- **Business Approval Required:** {d['approval']}\n\n")
    md.append("---\n\n")

md.append("## 3. Other Identified Technical Gaps & Remediation Plans\n\n")

gaps = [
    {
        "title": "1. PI Section Code Normalization (`section_code`)",
        "description": "Historical rows in `pi_sections` contain descriptive names (`section_name = 'Indications and Usage'`) but NULL `section_code`.",
        "impact": "Pre-MLR checks 1-4, 26, 45, 83, 381-389 rely on normalized section codes (`IND`, `DOS`, `WAR`, `CON`).",
        "plan": "Execute a safe, idempotent data backfill script mapping standard section names to canonical section codes before integration testing."
    },
    {
        "title": "2. Page Count Specification in Content Taxonomy vs. Brief Specs JSON",
        "description": "Item 290 validates document page limits. However, neither `content_taxonomy` nor `briefs` has an explicit `page_count` column.",
        "impact": "Page limits live inside `briefs.specs` JSON (e.g. `{\"page_limit\": 12}`).",
        "plan": "Context builder will extract `briefs.specs ->> 'page_limit'`, with fallback to layout analysis page counts."
    },
    {
        "title": "3. DAM Asset Linking to Embedded PDF Images",
        "description": "Pre-MLR analyzes images extracted from PDFs, but raster images inside PDFs do not retain CMS DAM asset IDs.",
        "impact": "Image licensing checks (Item 228) and alt text (Item 314) require correlating PDF images back to DAM records.",
        "plan": "Use document asset attachment metadata (`documents.assets`) and DAM image hash matching for automated correlation."
    }
]

for g in gaps:
    md.append(f"### {g['title']}\n")
    md.append(f"- **Technical Description:** {g['description']}\n")
    md.append(f"- **Impact on Pre-MLR Review:** {g['impact']}\n")
    md.append(f"- **Remediation Plan:** {g['plan']}\n\n")

output_path = Path('Integration_Documents/07_CMS_PreMLR_Business_Decisions_and_Gaps.md')
with open(output_path, 'w', encoding='utf-8') as f:
    f.write(''.join(md))

print(f"Successfully generated {output_path} ({output_path.stat().st_size} bytes)")

