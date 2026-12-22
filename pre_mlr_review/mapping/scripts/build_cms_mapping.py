#!/usr/bin/env python3
"""
Build CMS Checklist Mapping from MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx.

Reads tab 'Final 484' and outputs pre_mlr_review/mapping/generated/cms_mapping.json.
Enforces all 484 rows, strict class counts, and deterministic evidence_type derivation.
Supports primary 'evidence_type', full 'evidence_types' list, and 'validator_check' for Class A.
"""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
import openpyxl

MAPPING_DIR = Path(__file__).resolve().parents[1]
DEFAULT_WORKBOOK = MAPPING_DIR / "source" / "MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx"
DEFAULT_OUTPUT = MAPPING_DIR / "generated" / "cms_mapping.json"

EXPECTED_CLASS_COUNTS = {
    "A": 4,
    "B": 38,
    "C": 65,
    "D": 39,
    "E": 338,
}
TOTAL_ITEMS = 484

VALID_EVIDENCE_TYPES = {
    "pi_section",
    "claim",
    "brand_guideline",
    "brand_voice",
    "terminology",
    "regulatory_rule",
    "document_metadata",
    "asset",
    "brief_persona",
    "validator",
    "record_only",
    "not_cms",
}


def split_sources(s: str) -> list[str]:
    """Split comma-separated sources while respecting parentheses."""
    if not s or s.strip() == "" or s.strip() == "None":
        return []
    parts = []
    current = []
    depth = 0
    for char in s:
        if char == "(":
            depth += 1
            current.append(char)
        elif char == ")":
            depth -= 1
            current.append(char)
        elif char == "," and depth == 0:
            part = "".join(current).strip()
            if part:
                parts.append(part)
            current = []
        else:
            current.append(char)
    last = "".join(current).strip()
    if last:
        parts.append(last)
    return parts


def source_to_evidence_type(src: str) -> str:
    """Map a single table.column / validator string to its evidence type."""
    s = src.lower().strip()
    if s.startswith("post ") or "/api/" in s or "validator" in s or "regulatory-checks" in s:
        return "validator"
    if "brand_design_guidelines" in s:
        return "brand_guideline"
    if "brand_voice_guidelines" in s:
        return "brand_voice"
    if "pi_sections" in s or "pi_document_id" in s or "pi_documents" in s:
        return "pi_section"
    if any(k in s for k in ["claims.", "claim_pairings.", "claim_references."]):
        return "claim"
    if "terminology_rules" in s or "brands.name" in s:
        return "terminology"
    if "regulatory_rules" in s:
        return "regulatory_rule"
    if s.startswith("assets.") or s.startswith("asset_") or "asset_captions" in s or "asset_rights" in s:
        return "asset"
    if any(k in s for k in ["briefs.", "campaigns.", "hcp_personas.", "content_taxonomy"]):
        return "brief_persona"
    if any(k in s for k in ["documents.", "document_translations.", "publishing_channels.", "document_references."]):
        return "document_metadata"
    raise ValueError(f"Unparseable single CMS source '{src}'")


def parse_validator_check(s: str) -> dict[str, str]:
    """Parse 'route | check: check_key | result_reading' from workbook column.

    Returns dict with keys: 'route', 'check_key', 'result_reading'.
    """
    if not s or not s.strip():
        raise ValueError("Class A item must have a non-empty validator check description")
    parts = [p.strip() for p in s.split("|")]
    if len(parts) < 3:
        raise ValueError(
            f"Class A validator string must have at least 3 pipe-separated parts (route | check: <key> | <result>), got: '{s}'"
        )
    route = parts[0]
    raw_key = parts[1]
    if raw_key.lower().startswith("check:"):
        check_key = raw_key.split(":", 1)[1].strip()
    else:
        check_key = raw_key

    raw_reading = "|".join(parts[2:]).strip()
    if raw_reading.lower().startswith("result:"):
        result_reading = raw_reading.split(":", 1)[1].strip()
    else:
        result_reading = raw_reading

    return {
        "route": route,
        "check_key": check_key,
        "result_reading": result_reading,
    }


def derive_evidence_type(item_cls: str, src_str: str) -> str:
    """Derive primary evidence_type from workbook class and CMS table.column / validator."""
    if item_cls == "E" or not src_str or src_str.strip() in ("", "None"):
        return "not_cms"
    if item_cls == "D":
        return "record_only"
    if item_cls == "A":
        return "validator"

    s = src_str.lower().strip()

    # 1. validator: explicit HTTP validator route or function
    if s.startswith("post ") or "/api/" in s or "validator" in s or "regulatory-checks" in s:
        return "validator"

    # 2. brand_guideline: brand_design_guidelines table
    if "brand_design_guidelines" in s:
        return "brand_guideline"

    # 3. brand_voice: brand_voice_guidelines table
    if "brand_voice_guidelines" in s:
        return "brand_voice"

    # 4. pi_section: pi_sections or pi_document_id
    if "pi_sections" in s or "pi_document_id" in s:
        return "pi_section"

    # 5. brief_persona: briefs, campaigns, hcp_personas, content_taxonomy
    if any(k in s for k in ["briefs.", "campaigns.", "hcp_personas.", "content_taxonomy"]):
        return "brief_persona"

    # 6. claim: claims, claim_pairings, claim_references
    if any(k in s for k in ["claims.", "claim_pairings.", "claim_references."]):
        return "claim"

    # 7. terminology: terminology_rules or brands.name
    if "terminology_rules" in s or "brands.name" in s:
        return "terminology"

    # 8. regulatory_rule: regulatory_rules table
    if "regulatory_rules" in s:
        return "regulatory_rule"

    # 9. asset: assets or asset_rights or asset_captions
    if s.startswith("assets.") or s.startswith("asset_") or "asset_captions" in s or "asset_rights" in s:
        return "asset"

    # 10. document_metadata: document-level attributes / translations / publishing channels
    if any(k in s for k in ["documents.", "document_translations.", "publishing_channels.", "document_references."]):
        return "document_metadata"

    raise ValueError(f"Unparseable CMS source '{src_str}' for Class '{item_cls}'")


def generate_mapping_dict(workbook_path: Path = DEFAULT_WORKBOOK) -> dict:
    """Parse and validate all 484 rows from the authoritative v3 workbook in memory."""
    if not workbook_path.exists():
        raise FileNotFoundError(f"Workbook not found at {workbook_path}")

    wb = openpyxl.load_workbook(str(workbook_path), data_only=True)
    if "Final 484" not in wb.sheetnames:
        raise ValueError(f"Sheet 'Final 484' not found in {workbook_path}. Available: {wb.sheetnames}")

    sheet = wb["Final 484"]
    headers = [cell.value for cell in sheet[1]]
    expected_headers = ["Item #", "Review area", "Class", "CMS table.column / validator"]
    for eh in expected_headers:
        if eh not in headers:
            raise ValueError(f"Missing required header '{eh}' in workbook sheet 'Final 484'")

    rows = []
    for r in range(2, sheet.max_row + 1):
        vals = [sheet.cell(row=r, column=c).value for c in range(1, len(headers) + 1)]
        if any(vals is not None and str(vals).strip() != "" for vals in vals):
            row_dict = dict(zip(headers, vals))
            rows.append(row_dict)

    if len(rows) != TOTAL_ITEMS:
        raise ValueError(f"Expected {TOTAL_ITEMS} rows, got {len(rows)}")

    # Validate item numbers
    item_nums = [r.get("Item #") for r in rows]
    if any(not isinstance(n, int) for n in item_nums):
        raise ValueError("All 'Item #' values must be integers")
    if set(item_nums) != set(range(1, TOTAL_ITEMS + 1)):
        raise ValueError("Item numbers must be exactly 1 to 484 with no gaps or duplicates")

    # Validate class counts
    class_counts = {}
    for r in rows:
        cls = str(r.get("Class")).strip()
        class_counts[cls] = class_counts.get(cls, 0) + 1

    for cls, expected_count in EXPECTED_CLASS_COUNTS.items():
        actual = class_counts.get(cls, 0)
        if actual != expected_count:
            raise ValueError(f"Class '{cls}' count mismatch: expected {expected_count}, got {actual}")

    # Build entries
    items_out = []
    counts_by_evidence = {}

    for r in rows:
        item_num = int(r["Item #"])
        review_area = str(r.get("Review area") or "").strip()
        checklist_item = str(r.get("Checklist item") or "").strip()
        item_cls = str(r.get("Class") or "").strip()
        raw_source = r.get("CMS table.column / validator")
        source_str = "" if raw_source is None else str(raw_source).strip()

        evidence_type = derive_evidence_type(item_cls, source_str)
        if evidence_type not in VALID_EVIDENCE_TYPES:
            raise ValueError(f"Invalid evidence type '{evidence_type}' for item #{item_num}")

        counts_by_evidence[evidence_type] = counts_by_evidence.get(evidence_type, 0) + 1

        validator_check = None
        if item_cls == "E":
            cms_sources = []
            evidence_types = ["not_cms"]
        elif item_cls == "D":
            cms_sources = split_sources(source_str)
            evidence_types = ["record_only"]
        elif item_cls == "A":
            validator_check = parse_validator_check(source_str)
            cms_sources = [validator_check["route"]]
            evidence_types = ["validator"]
        else:
            cms_sources = split_sources(source_str)
            if not cms_sources:
                raise ValueError(f"Item #{item_num} (Class {item_cls}) has empty cms_sources")
            types = [evidence_type]
            for src in cms_sources:
                t = source_to_evidence_type(src)
                if t not in types:
                    types.append(t)
            evidence_types = types

        usable_level = str(r.get("Usable level")).strip() if r.get("Usable level") is not None else None
        depends_on = str(r.get("Depends on")).strip() if r.get("Depends on") is not None else None
        schema_status = str(r.get("Schema status")).strip() if r.get("Schema status") is not None else None
        evidence_audit_fit = str(r.get("Evidence audit")).strip() if r.get("Evidence audit") is not None else None
        note = str(r.get("Note")).strip() if r.get("Note") is not None else None

        entry = {
            "item_number": item_num,
            "review_area": review_area,
            "checklist_item": checklist_item,
            "class": item_cls,
            "evidence_type": evidence_type,
            "evidence_types": evidence_types,
            "cms_sources": cms_sources,
            "usable_level": usable_level,
            "depends_on": depends_on,
            "schema_status": schema_status,
            "evidence_audit_fit": evidence_audit_fit,
            "note": note,
        }
        if validator_check is not None:
            entry["validator_check"] = validator_check
        items_out.append(entry)

    # Sort items by item_number
    items_out.sort(key=lambda x: x["item_number"])

    multi_type_count = sum(1 for it in items_out if len(it["evidence_types"]) > 1)

    return {
        "schema_version": "1.0.0",
        "source_workbook": workbook_path.name,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "total_items": len(items_out),
        "counts_by_class": class_counts,
        "counts_by_evidence_type": counts_by_evidence,
        "multi_evidence_type_count": multi_type_count,
        "items": items_out,
    }


def build_mapping(workbook_path: Path = DEFAULT_WORKBOOK, output_path: Path = DEFAULT_OUTPUT) -> dict:
    output_payload = generate_mapping_dict(workbook_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(output_payload, f, indent=2, ensure_ascii=False)

    return output_payload


if __name__ == "__main__":
    wb_arg = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_WORKBOOK
    out_arg = Path(sys.argv[2]) if len(sys.argv) > 2 else DEFAULT_OUTPUT
    try:
        payload = build_mapping(wb_arg, out_arg)
        print(f"SUCCESS: Generated {out_arg} from {wb_arg}")
        print(f"Total items: {payload['total_items']}")
        print(f"Class counts: {payload['counts_by_class']}")
        print(f"Evidence type counts: {payload['counts_by_evidence_type']}")
        print(f"Items with >1 evidence type: {payload['multi_evidence_type_count']}")
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
