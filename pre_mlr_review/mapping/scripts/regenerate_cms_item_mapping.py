#!/usr/bin/env python3
"""
Regenerates pre_mlr_review/mapping/generated/cms_item_mapping.json from the master workbook.

Reads tab 'Final 484' from MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx,
filtering ONLY rows where column F ('Checked in') is exactly 'CMS' (108 items).
Combines workbook item numbers and classes with provider/payload routing metadata
(either from an explicit CSV via --csv or from the canonical committed JSON),
and enforces exact count 108 and class split (A: 4, B: 38, C: 65, D: 1).
"""

from __future__ import annotations

import csv
import json
from pathlib import Path
import sys
import openpyxl

MAPPING_DIR = Path(__file__).resolve().parents[1]
DEFAULT_WORKBOOK = MAPPING_DIR / "source" / "MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx"
DEFAULT_OUTPUT = MAPPING_DIR / "generated" / "cms_item_mapping.json"

EXPECTED_COUNTS = {"C": 65, "B": 38, "A": 4, "D": 1}
EXPECTED_TOTAL = 108


def resolve_workbook(wb_path: Path | None = None) -> Path:
    if wb_path and Path(wb_path).exists():
        return Path(wb_path)
    if DEFAULT_WORKBOOK.exists():
        return DEFAULT_WORKBOOK
    raise FileNotFoundError(f"Workbook not found at {DEFAULT_WORKBOOK}")


def _load_routing_specs(
    csv_path: Path | None = None,
    json_path: Path | None = None,
) -> dict[int, dict]:
    """Load 108-item routing metadata from an explicit CSV override or committed JSON."""
    if csv_path is not None:
        actual_csv = Path(csv_path)
        if not actual_csv.exists():
            raise FileNotFoundError(f"CSV mapping file not found at {actual_csv}")
        specs: dict[int, dict] = {}
        with open(actual_csv, "r", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for r in reader:
                ino = int(r["item_number"])
                providers = [p.strip() for p in r["providers"].split(",") if p.strip()]
                specs[ino] = {
                    "item_number": ino,
                    "class": r["class"].strip(),
                    "providers": providers,
                    "payload_path": r["payload_path"].strip(),
                    "pre_mlr_action": r["pre_mlr_action"].strip(),
                    "not_configured_rule": r["not_configured_rule"].strip(),
                    "dependency": r["dependency"].strip(),
                }
        return specs

    actual_json = Path(json_path) if json_path else DEFAULT_OUTPUT
    if not actual_json.exists():
        raise FileNotFoundError(
            f"Routing metadata source not found at {actual_json}; pass --csv <path> to supply a routing CSV"
        )
    data = json.loads(actual_json.read_text(encoding="utf-8"))
    return {int(entry["item_number"]): entry for entry in data.get("items", [])}


def build_cms_108_mapping_dict(
    wb_path: Path | None = None,
    csv_path: Path | None = None,
    routing_json_path: Path | None = None,
) -> dict:
    actual_wb = resolve_workbook(wb_path)
    routing_specs = _load_routing_specs(csv_path=csv_path, json_path=routing_json_path)

    # Read workbook Final 484
    wb = openpyxl.load_workbook(str(actual_wb), data_only=True)
    sheet = wb["Final 484"]

    items = []
    class_tallies = {"C": 0, "B": 0, "A": 0, "D": 0}

    for row_idx in range(2, sheet.max_row + 1):
        col_f = sheet.cell(row=row_idx, column=6).value
        if col_f and str(col_f).strip() == "CMS":
            item_no = int(sheet.cell(row=row_idx, column=1).value)
            cls = str(sheet.cell(row=row_idx, column=5).value).strip()

            if item_no not in routing_specs:
                raise ValueError(f"Item #{item_no} (Class {cls}) from workbook not found in routing specification")

            spec = routing_specs[item_no]
            if spec["class"] != cls:
                raise ValueError(
                    f"Class mismatch for item #{item_no}: workbook={cls} vs routing_spec={spec['class']}"
                )

            class_tallies[cls] = class_tallies.get(cls, 0) + 1
            items.append(spec)

    if len(items) != EXPECTED_TOTAL:
        raise ValueError(f"Expected exactly {EXPECTED_TOTAL} items, got {len(items)}")

    if class_tallies != EXPECTED_COUNTS:
        raise ValueError(f"Class count mismatch: expected {EXPECTED_COUNTS}, got {class_tallies}")

    # Sort deterministically by item_number
    items.sort(key=lambda x: x["item_number"])

    return {
        "schema_version": "2.0.0",
        "source": "MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx (Sheet: Final 484, Column F == CMS)",
        "total_items": len(items),
        "counts_by_class": class_tallies,
        "items": items,
    }


def main():
    import argparse

    parser = argparse.ArgumentParser(description="Validate/regenerate 108-item CMS mapping JSON.")
    parser.add_argument("output", nargs="?", type=Path, default=DEFAULT_OUTPUT, help="Output JSON path")
    parser.add_argument("--write", action="store_true", help="Write regenerated JSON to disk")
    parser.add_argument("--csv", dest="csv_path", type=Path, default=None, help="Optional routing CSV override")
    args = parser.parse_args()

    result = build_cms_108_mapping_dict(csv_path=args.csv_path)
    print(f"Successfully generated mapping for {result['total_items']} items.")
    print("Class breakdown:", result["counts_by_class"])

    if args.write:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with open(args.output, "w", encoding="utf-8") as f:
            json.dump(result, f, indent=2)
            f.write("\n")
        print(f"Wrote generated mapping to {args.output}")
    else:
        print("Run with --write to save to", args.output)


if __name__ == "__main__":
    main()

