"""Generate ``mlr_backend/agents/checklist_registry.json`` from the consolidation sheet.

The 484-item checklist and its 57-agent grouping live in
``documents/MLR_Agent_Consolidation_57agents.xlsx`` (sheets ``Agent_Map`` and
``Agent_Summary``). This script turns them into a version-controlled JSON
registry - the single source of truth for checklist item numbers and wording.

Usage:
    python scripts/build_checklist_registry.py [path/to/MLR_Agent_Consolidation_57agents.xlsx]
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_SHEET = ROOT / "documents" / "MLR_Agent_Consolidation_57agents.xlsx"
OUT = ROOT / "mlr_backend" / "agents" / "checklist_registry.json"

ALL_TYPES = ["detail_aid", "approved_email", "webpage", "patient_leaflet", "conference_poster"]
PROMOTIONAL = ["detail_aid", "approved_email", "webpage", "patient_leaflet"]

# Sheet audience label -> backend material types. Labels the backend has no type
# for (ads, testimonials, videos) map to the promotional types they resemble so
# their items still run; tune here and regenerate.
MATERIAL_MAP: dict[str, list[str]] = {
    "all materials": ALL_TYPES,
    "all promotional materials": ALL_TYPES,
    "detail aids": ["detail_aid"],
    "clms": ["detail_aid"],
    "clms/call scripts": ["detail_aid"],
    "emails": ["approved_email"],
    "promotional emails": ["approved_email"],
    "websites": ["webpage"],
    "digital/web content": ["webpage"],
    "patient materials": ["patient_leaflet"],
    "posters/infographics": ["conference_poster"],
    "speaker presentations": ["conference_poster"],
    "advertisements": PROMOTIONAL,
    "journal ads": ["detail_aid"],
    "case studies/testimonials": ["patient_leaflet", "webpage"],
    "videos/animations": ["webpage"],
}

SOURCE_MAP = {
    "label": "label",
    "claims": "claims",
    "csr": "csr",
    "literature": "literature",
    "brand guidelines": "brand_guidelines",
}


def material_types(applicable: str) -> list[str]:
    """Resolve a sheet audience string to backend material types (order kept)."""
    types: list[str] = []
    for label in str(applicable or "").split(","):
        mapped = MATERIAL_MAP.get(label.strip().lower())
        if mapped is None:
            raise ValueError(f"Unmapped material label {label.strip()!r}; add it to MATERIAL_MAP")
        types += [t for t in mapped if t not in types]
    return types or list(ALL_TYPES)


def source_docs(cell: str) -> list[str]:
    """Resolve 'Brand Guidelines / Claims' style cells to source-doc values."""
    out: list[str] = []
    for part in str(cell or "").split("/"):
        key = part.strip().lower()
        if key and key != "-":
            if key not in SOURCE_MAP:
                raise ValueError(f"Unmapped source document {part.strip()!r}")
            out.append(SOURCE_MAP[key])
    return out


def build(sheet_path: Path) -> dict:
    wb = openpyxl.load_workbook(sheet_path, read_only=True, data_only=True)
    agents = []
    for r in wb["Agent_Summary"].iter_rows(min_row=2, values_only=True):
        if not r[0]:
            continue
        agents.append({
            "agent_id": str(r[0]).strip(),
            "review_area": str(r[1]).strip(),
            "kind": "grounded" if str(r[2]).strip().lower() == "grounded" else "rule",
            "source_docs": source_docs(r[4]),
            "check_groups": str(r[5] or "").strip(),
            "theme": str(r[6] or "").strip(),
        })
    items = []
    for r in wb["Agent_Map"].iter_rows(min_row=2, values_only=True):
        if r[0] is None:
            continue
        items.append({
            "item_number": int(r[0]),
            "review_area": str(r[1]).strip(),
            "agent_id": str(r[2]).strip(),
            "check_group": str(r[4] or "").strip(),
            "sub_check": str(r[5] or "").strip(),
            "text": " ".join(str(r[6] or "").split()),
            "validation_type": str(r[7] or "").strip(),
            "applicable_material": str(r[8] or "").strip(),
            "material_types": material_types(r[8]),
        })
    items.sort(key=lambda i: i["item_number"])
    known = {a["agent_id"] for a in agents}
    unknown = {i["agent_id"] for i in items} - known
    if unknown:
        raise ValueError(f"Items assigned to agents missing from Agent_Summary: {sorted(unknown)}")
    return {"source": sheet_path.name, "items": items, "agents": agents}


if __name__ == "__main__":
    sheet = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_SHEET
    registry = build(sheet)
    OUT.write_text(json.dumps(registry, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}: {len(registry['items'])} items, {len(registry['agents'])} agents")
