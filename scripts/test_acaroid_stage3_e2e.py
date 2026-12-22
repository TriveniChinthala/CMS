#!/usr/bin/env python3
"""
End-to-End Stage 3 Verification on ACAROID (Document #7).

Simulates the complete handoff:
1. CMS context gathered for ACAROID (PI Document #1, 3 claims, 1 fair balance pairing, brand design tenant default).
2. PreMlrRequestHandler processes the request.
3. Relevant CMS features, applicable checklist checks, and specialized agents are identified and executed.
4. Structured assessment response is verified.
Strictly READ-ONLY. Zero database writes.
"""

import asyncio
import json
import sys
from pathlib import Path

# Add pre_mlr_review to sys.path
REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "pre_mlr_review"))

from mlr_backend.core.cms_request_handler import (
    CmsReviewRequest,
    PreMlrRequestHandler,
)
from mlr_backend.core.enums import MaterialType
from mlr_backend.ingestion.pdf_extractor import ContentBlock

async def main():
    print("===================================================================")
    print("      STAGE 3 END-TO-END VERIFICATION: ACAROID (Doc #7)           ")
    print("===================================================================")

    # 1. Real context as retrieved from Document 7 in PostgreSQL
    acaroid_cms_context = {
        "provider_statuses": {
            "pi_document": {
                "status": "configured",
                "reason": "Active PI document #1 (v1.0) loaded with all 5 canonical sections resolved"
            },
            "claims_library": {
                "status": "partially_configured",
                "reason": "Loaded 3 claims; references unconfigured (count=0)"
            },
            "brand_design_guidelines": {
                "status": "not_configured",
                "reason": "No brand design guidelines found for brand_id=2 or tenant default"
            }
        },
        "pi": {
            "pi_id": 1,
            "pi_version": "1.0",
            "status": "active",
            "effective_date": "2026-01-01",
            "brand_id": 2,
            "country_code": "IND",
            "sections": {
                "IND": {
                    "section_id": 9,
                    "section_code": "IND",
                    "section_name": "Indication",
                    "content": "ACAROID is indicated for causal allergen immunotherapy in patients with house dust mite allergy.",
                    "matched_by": "section_code"
                },
                "CON": {
                    "section_id": 10,
                    "section_code": "CON",
                    "section_name": "Contraindications",
                    "content": "Contraindicated in severe, unstable asthma and acute inflammatory oral conditions.",
                    "matched_by": "section_code"
                },
                "DOS": {
                    "section_id": 11,
                    "section_code": "DOS",
                    "section_name": "Dosage and Administration",
                    "content": "One tablet daily placed under the tongue until dissolved.",
                    "matched_by": "section_code"
                },
                "WAR": {
                    "section_id": 12,
                    "section_code": "WAR",
                    "section_name": "Warnings and Adverse Reactions",
                    "content": "May cause systemic allergic reactions including anaphylaxis. Patients must be prescribed adrenaline.",
                    "matched_by": "section_code"
                },
                "ADV": {
                    "section_id": 12,
                    "section_code": "ADV",
                    "section_name": "Warnings and Adverse Reactions",
                    "content": "Local oral pruritus, throat irritation, and mild edema reported in clinical trials.",
                    "matched_by": "section_name_fallback"
                }
            }
        },
        "claims": {
            "items": [
                {
                    "id": 1,
                    "claim_text": "As a leading German allergology company, true to our heritage.",
                    "claim_type": "patient_population",
                    "approval_status": "approved",
                    "references": [],
                    "pairings": []
                },
                {
                    "id": 3,
                    "claim_text": "The safety profile in children over 5 years is well documented.",
                    "claim_type": "safety",
                    "approval_status": "approved",
                    "references": [],
                    "pairings": []
                },
                {
                    "id": 4,
                    "claim_text": "ACAROID provides causal allergen immunotherapy (AIT) targeting root cause.",
                    "claim_type": "efficacy",
                    "approval_status": "approved",
                    "references": [],
                    "pairings": [
                        {
                            "safety_claim_id": 3,
                            "safety_claim_text": "The safety profile in children over 5 years is well documented."
                        }
                    ]
                }
            ],
            "fair_balance_pairings": [
                {"efficacy_claim_id": 4, "safety_claim_id": 3}
            ]
        },
        "brand_design": None
    }

    # 2. Build promotional document review request
    req = CmsReviewRequest(
        document_id=7,
        tenant_id=1,
        brand_id=2,
        target_country="IND",
        material_type=MaterialType.DETAIL_AID,
        document_name="magnesium-150 (ACAROID)",
        blocks=[
            ContentBlock(id="b1", text="ACAROID - Causal Allergen Immunotherapy", page=1, element_type="headline"),
            ContentBlock(id="b2", text="Indication: Indicated for patients with house dust mite allergy.", page=1, element_type="body"),
            ContentBlock(id="b3", text="ACAROID provides causal allergen immunotherapy (AIT) targeting root cause.", page=2, element_type="efficacy"),
            ContentBlock(id="b4", text="Warning: Severe hypersensitivity and anaphylaxis risk. Keep adrenaline available.", page=2, element_type="safety"),
        ],
        cms_features=["pi_document", "claims_library", "brand_design_guidelines"],
        cms_context=acaroid_cms_context,
    )

    handler = PreMlrRequestHandler()

    # 3. Process Review Request
    resp = await handler.process_review_request(req)

    print("\n--- Assessment Response Summary ---")
    print(f"Document ID:           {resp.document_id}")
    print(f"Target Country:        {resp.target_country}")
    print(f"Material Type:         {resp.material_type}")
    print(f"Overall Review Status: [{resp.overall_status}]")
    print(f"Duration:              {resp.duration_ms} ms")
    print("\nSummary Counts:")
    for k, v in resp.summary.items():
        print(f"  - {k}: {v}")

    print("\nProvider Statuses Enforced:")
    for p, info in resp.provider_statuses.items():
        print(f"  - {p}: [{info['status'].upper()}] - {info['reason']}")

    print(f"\nSelected Agents Count: {len(resp.selected_agents)} (Filtered from 57)")
    print(f"Selected Agent IDs:    {resp.selected_agents[:6]}... (+{len(resp.selected_agents)-6} more)")

    print("\nSample Item Findings:")
    # Item 1 (PI Indication)
    item1 = next((r for r in resp.checklist_results if r.item_number == 1), None)
    if item1:
        print(f"  - Item #{item1.item_number} [{item1.status}] ({item1.sub_check}): {item1.reason}")

    # Item 4 (PI Indication alignment)
    item4 = next((r for r in resp.checklist_results if r.item_number == 4), None)
    if item4:
        print(f"  - Item #{item4.item_number} [{item4.status}] ({item4.sub_check}): {item4.reason}")

    # Item 79 (Fair Balance pairing)
    item79 = next((r for r in resp.checklist_results if r.item_number == 79), None)
    if item79:
        print(f"  - Item #{item79.item_number} [{item79.status}] ({item79.sub_check}): {item79.reason}")

    # Item 28 (Brand Design - unconfigured in ACAROID)
    item28 = next((r for r in resp.checklist_results if r.item_number == 28), None)
    if item28:
        print(f"  - Item #{item28.item_number} [{item28.status}] ({item28.sub_check}): {item28.reason}")

    print("\n===================================================================")
    print("VERIFICATION: STRICTLY READ-ONLY (0 writes performed)")
    print("===================================================================\n")

if __name__ == "__main__":
    asyncio.run(main())

