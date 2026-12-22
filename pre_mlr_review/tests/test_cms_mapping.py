"""Unit tests for CMS Checklist Mapping data and loader.

Enforces:
- File has exactly 484 entries.
- Every item number 1 to 484 is present exactly once.
- No item is in multiple classes.
- Class A, B, and C items have non-empty cms_sources.
- Class E items have no cms_sources.
- Class counts match the workbook exactly: A: 4, B: 38, C: 65, D: 39, E: 338.
- Lookup by item number, class, evidence type, and validator check.
- Every Class A item has a validator_check; no Class B, C, D, or E item has one.
- Direct parity check against mapping/source/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx.
- Supports both primary evidence_type and complete evidence_types list.
"""

from __future__ import annotations

import json
from pathlib import Path
import pytest

from mlr_backend.core.cms_mapping import CmsMapping, load_cms_mapping, get_cms_mapping

PRE_MLR_ROOT = Path(__file__).resolve().parents[1]
MAPPING_DIR = PRE_MLR_ROOT / "mapping"
MAPPING_FILE = MAPPING_DIR / "generated" / "cms_mapping.json"
WORKBOOK_FILE = MAPPING_DIR / "source" / "MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx"

EXPECTED_CLASS_COUNTS = {
    "A": 4,
    "B": 38,
    "C": 65,
    "D": 39,
    "E": 338,
}
TOTAL_ITEMS = 484
CMS_SETTLED_TOTAL = 107  # A + B + C

ALLOWED_EVIDENCE_TYPES = {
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


@pytest.fixture(scope="module")
def mapping() -> CmsMapping:
    assert MAPPING_FILE.exists(), f"cms_mapping.json missing at {MAPPING_FILE}"
    return load_cms_mapping(MAPPING_FILE)


def test_mapping_file_schema_and_metadata(mapping: CmsMapping):
    assert mapping.schema_version == "1.0.0"
    assert mapping.source_workbook == "MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx"
    assert mapping.generated_at
    assert len(mapping) == TOTAL_ITEMS


def test_exactly_484_entries(mapping: CmsMapping):
    assert len(mapping) == TOTAL_ITEMS
    all_items = mapping.all_items()
    assert len(all_items) == TOTAL_ITEMS


def test_every_item_number_present_once(mapping: CmsMapping):
    item_numbers = [item.item_number for item in mapping.all_items()]
    assert len(item_numbers) == TOTAL_ITEMS
    assert set(item_numbers) == set(range(1, TOTAL_ITEMS + 1))
    assert len(set(item_numbers)) == TOTAL_ITEMS


def test_no_item_in_multiple_classes(mapping: CmsMapping):
    class_sets: dict[str, set[int]] = {}
    for cls in EXPECTED_CLASS_COUNTS:
        items = mapping.get_by_class(cls)
        item_ids = {it.item_number for it in items}
        class_sets[cls] = item_ids

    # Check pairwise disjoint
    classes = list(EXPECTED_CLASS_COUNTS.keys())
    for i in range(len(classes)):
        for j in range(i + 1, len(classes)):
            c1, c2 = classes[i], classes[j]
            overlap = class_sets[c1].intersection(class_sets[c2])
            assert not overlap, f"Items in both Class {c1} and {c2}: {overlap}"

    # Check union covers all 484
    union_all = set().union(*class_sets.values())
    assert union_all == set(range(1, TOTAL_ITEMS + 1))


def test_class_counts_match_workbook_exact(mapping: CmsMapping):
    for cls, expected_count in EXPECTED_CLASS_COUNTS.items():
        items = mapping.get_by_class(cls)
        assert len(items) == expected_count, (
            f"Class {cls} count mismatch: expected {expected_count}, got {len(items)}"
        )
        assert mapping.counts_by_class.get(cls) == expected_count

    # CMS settles A+B+C = 108
    cms_settled = len(mapping.get_by_class("A")) + len(mapping.get_by_class("B")) + len(mapping.get_by_class("C"))
    assert cms_settled == CMS_SETTLED_TOTAL


def test_class_abc_items_have_cms_sources(mapping: CmsMapping):
    for cls in ("A", "B", "C"):
        items = mapping.get_by_class(cls)
        for item in items:
            assert item.cms_sources, f"Item #{item.item_number} (Class {cls}) has empty cms_sources"
            assert isinstance(item.cms_sources, list)
            assert len(item.cms_sources) >= 1
            for src in item.cms_sources:
                assert isinstance(src, str)
                assert src.strip() != ""
            assert item.is_cms_settled is True
            assert item.is_external is False


def test_class_e_items_have_no_cms_sources(mapping: CmsMapping):
    class_e_items = mapping.get_by_class("E")
    assert len(class_e_items) == 338
    for item in class_e_items:
        assert item.cms_sources == [], f"Item #{item.item_number} (Class E) should have empty cms_sources, got {item.cms_sources}"
        assert item.evidence_type == "not_cms"
        assert item.evidence_types == ["not_cms"]
        assert item.is_external is True
        assert item.is_cms_settled is False


def test_class_d_items_are_record_only_with_sources(mapping: CmsMapping):
    class_d_items = mapping.get_by_class("D")
    assert len(class_d_items) == 39
    for item in class_d_items:
        assert item.evidence_type == "record_only"
        assert item.evidence_types == ["record_only"]
        assert item.is_record_only is True
        assert item.is_cms_settled is False
        assert item.cms_sources, f"Class D item #{item.item_number} missing record cms_sources"


def test_evidence_types_set_and_lookups(mapping: CmsMapping):
    for item in mapping.all_items():
        assert item.evidence_type in ALLOWED_EVIDENCE_TYPES, (
            f"Item #{item.item_number} has unknown evidence_type '{item.evidence_type}'"
        )
        assert item.evidence_types, f"Item #{item.item_number} has empty evidence_types list"
        assert item.evidence_type in item.evidence_types, f"Item #{item.item_number} missing primary type from evidence_types"
        for et in item.evidence_types:
            assert et in ALLOWED_EVIDENCE_TYPES, f"Item #{item.item_number} has unknown type '{et}' in evidence_types"

    # Check validator lookup
    validators = mapping.get_by_evidence_type("validator", primary_only=True)
    validator_item_nums = sorted([it.item_number for it in validators])
    assert validator_item_nums == [228, 256, 394, 444], f"Expected validators [228, 256, 394, 444], got {validator_item_nums}"

    # Check specific items
    item_359 = mapping.get_item(359)
    assert item_359 is not None
    assert item_359.item_class == "B"
    assert item_359.evidence_type == "asset"
    assert item_359.evidence_types == ["asset"]
    assert "assets.file_size" in item_359.cms_sources

    item_243 = mapping.get_item(243)
    assert item_243 is not None
    assert item_243.item_class == "D"
    assert item_243.evidence_type == "record_only"

    item_366 = mapping.get_item(366)
    assert item_366 is not None
    assert item_366.item_class == "D"
    assert item_366.evidence_type == "record_only"

    item_473 = mapping.get_item(473)
    assert item_473 is not None
    assert item_473.item_class == "D"
    assert item_473.evidence_type == "record_only"


def test_class_a_validator_checks(mapping: CmsMapping):
    class_a_items = mapping.get_by_class("A")
    assert len(class_a_items) == 4
    class_a_nums = sorted([it.item_number for it in class_a_items])
    assert class_a_nums == [228, 256, 394, 444]

    # Every Class A item has a validator_check
    for item in class_a_items:
        assert item.validator_check is not None, f"Item #{item.item_number} missing validator_check"
        assert isinstance(item.validator_check, dict)
        assert item.validator_check.get("route"), f"Item #{item.item_number} missing route"
        assert item.validator_check.get("check_key"), f"Item #{item.item_number} missing check_key"
        assert item.validator_check.get("result_reading"), f"Item #{item.item_number} missing result_reading"
        assert item.is_validator is True

    # No Class B, C, D, or E item has one
    for cls in ("B", "C", "D", "E"):
        for item in mapping.get_by_class(cls):
            assert item.validator_check is None, (
                f"Item #{item.item_number} (Class {cls}) should not have validator_check, got {item.validator_check}"
            )
            assert item.is_validator is False

    # Also check through CmsMapping.get_validator_items()
    validator_items = mapping.get_validator_items()
    assert len(validator_items) == 4
    assert sorted([it.item_number for it in validator_items]) == [228, 256, 394, 444]


def test_multi_evidence_types_count_and_items(mapping: CmsMapping):
    multi_items = mapping.get_multi_evidence_type_items()
    assert len(multi_items) == 8, f"Expected 8 multi-evidence-type items, got {len(multi_items)}"
    multi_nums = sorted([it.item_number for it in multi_items])
    assert multi_nums == [8, 29, 75, 90, 172, 333, 363, 406]

    # Verify item 8 touches both pi_section and claim
    it8 = mapping.get_item(8)
    assert it8 is not None
    assert it8.evidence_type == "pi_section"
    assert set(it8.evidence_types) == {"pi_section", "claim"}

    # Verify item 75 touches pi_section and document_metadata
    it75 = mapping.get_item(75)
    assert it75 is not None
    assert it75.evidence_type == "pi_section"
    assert set(it75.evidence_types) == {"pi_section", "document_metadata"}


def test_not_verified_items_flagged_not_configured(mapping: CmsMapping):
    # Items 331, 364, 374 are NOT_VERIFIED -> is_configured should be False
    for num in (331, 364, 374):
        item = mapping.get_item(num)
        assert item is not None
        assert item.schema_status == "NOT_VERIFIED"
        assert item.is_configured is False, f"Item #{num} should not be configured"


def test_direct_workbook_parity(mapping: CmsMapping):
    assert WORKBOOK_FILE.exists(), f"Authoritative workbook missing at {WORKBOOK_FILE}"

    import openpyxl
    wb = openpyxl.load_workbook(str(WORKBOOK_FILE), data_only=True)
    sheet = wb["Final 484"]
    headers = [cell.value for cell in sheet[1]]

    rows = []
    for r in range(2, sheet.max_row + 1):
        vals = [sheet.cell(row=r, column=c).value for c in range(1, len(headers) + 1)]
        if any(vals is not None and str(vals).strip() != "" for vals in vals):
            rows.append(dict(zip(headers, vals)))

    assert len(rows) == TOTAL_ITEMS

    for r in rows:
        num = int(r["Item #"])
        expected_cls = str(r["Class"]).strip().upper()
        expected_area = str(r["Review area"]).strip()
        expected_text = str(r["Checklist item"]).strip()

        item = mapping.get_item(num)
        assert item is not None, f"Item #{num} missing in mapping"
        assert item.item_class == expected_cls, (
            f"Item #{num} class mismatch: workbook {expected_cls} vs mapping {item.item_class}"
        )
        assert item.review_area == expected_area, (
            f"Item #{num} review area mismatch: workbook {expected_area} vs mapping {item.review_area}"
        )
        assert item.checklist_item == expected_text, (
            f"Item #{num} checklist item mismatch: workbook {expected_text} vs mapping {item.checklist_item}"
        )


def test_committed_484_json_equals_workbook_generator_output():
    """Drift check: generated/cms_mapping.json must match v3 workbook generator output (excluding timestamp)."""
    import sys

    scripts_dir = MAPPING_DIR / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))

    from build_cms_mapping import generate_mapping_dict

    assert WORKBOOK_FILE.exists(), f"Authoritative workbook missing at {WORKBOOK_FILE}"
    generated = generate_mapping_dict(WORKBOOK_FILE)
    committed = json.loads(MAPPING_FILE.read_text(encoding="utf-8"))

    for key in (
        "schema_version",
        "source_workbook",
        "total_items",
        "counts_by_class",
        "counts_by_evidence_type",
        "multi_evidence_type_count",
        "items",
    ):
        assert committed.get(key) == generated.get(key), (
            f"Committed cms_mapping.json field '{key}' drifted from v3 workbook generator output!"
        )


def _parse_pg_migrations_schema(migrations_dir: Path) -> dict[str, set[str]]:
    """Parse PostgreSQL DDL migrations into a mapping of table_name -> column set."""
    import re

    sql_chunks = []
    for path in sorted(migrations_dir.glob("*.sql")):
        txt = path.read_text(encoding="utf-8")
        txt = re.sub(r"/\*.*?\*/", " ", txt, flags=re.S)
        txt = re.sub(r"--[^\n]*", " ", txt)
        sql_chunks.append(txt)
    full_sql = "\n".join(sql_chunks)

    tables: dict[str, set[str]] = {}
    ignored_keywords = {"CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN"}

    for m in re.finditer(
        r"\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\s*\(",
        full_sql,
        re.I,
    ):
        cols = tables.setdefault(m.group(1).lower(), set())
        i, depth = m.end(), 1
        while i < len(full_sql) and depth > 0:
            if full_sql[i] == "(":
                depth += 1
            elif full_sql[i] == ")":
                depth -= 1
            i += 1
        body = full_sql[m.end() : i - 1]
        parts, cur, d, in_sq = [], [], 0, False
        for ch in body:
            if ch == "'":
                in_sq = not in_sq
            if not in_sq:
                if ch == "(":
                    d += 1
                elif ch == ")":
                    d -= 1
                elif ch == "," and d == 0:
                    parts.append("".join(cur).strip())
                    cur = []
                    continue
            cur.append(ch)
        if cur:
            parts.append("".join(cur).strip())
        for part in parts:
            tokens = part.split()
            first = tokens[0].strip('"') if tokens else ""
            if first and first.upper() not in ignored_keywords:
                cols.add(first.lower())

    for m in re.finditer(
        r"\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\s+(.*?);",
        full_sql,
        re.I | re.S,
    ):
        cols = tables.setdefault(m.group(1).lower(), set())
        for cm in re.finditer(
            r"\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)\b",
            m.group(2),
            re.I,
        ):
            if cm.group(1).upper() not in ignored_keywords:
                cols.add(cm.group(1).lower())

    return tables


def _collect_mounted_api_routes(routes_index: Path) -> set[str]:
    """Recursively collect all mounted Express route paths under /api."""
    import re

    def resolve_ts(base_file: Path, imp: str) -> Path | None:
        if not imp.startswith("."):
            return None
        raw = base_file.parent / imp
        for cand in (raw.with_suffix(".ts"), raw / "index.ts", raw):
            if cand.is_file():
                return cand.resolve()
        return None

    def walk(file_path: Path, prefix: str, seen: set[tuple[Path, str]]) -> set[str]:
        key = (file_path.resolve(), prefix)
        if key in seen:
            return set()
        seen.add(key)
        txt = file_path.read_text(encoding="utf-8")

        imports: dict[str, Path] = {}
        for m in re.finditer(r"import\s+([A-Za-z0-9_]+)\s+from\s+['\"]([^'\"]+)['\"]", txt):
            resolved = resolve_ts(file_path, m.group(2))
            if resolved:
                imports[m.group(1)] = resolved

        mounted: set[str] = set()
        router_ref = r"\b(?:router|adminRouter|refRouter|damRouter)"
        for m in re.finditer(rf"{router_ref}\.use\(([^;]+?)\);", txt, re.S):
            args = [a.strip() for a in m.group(1).split(",")]
            if len(args) >= 2 and args[0].startswith(("'", '"')):
                sub = args[0].strip("'\"")
                sub_prefix = (prefix.rstrip("/") + "/" + sub.lstrip("/")).rstrip("/") or "/"
                for sym in args[1:]:
                    if sym in imports:
                        mounted |= walk(imports[sym], sub_prefix, seen)
            elif len(args) == 1 and args[0] in imports:
                mounted |= walk(imports[args[0]], prefix, seen)

        for m in re.finditer(
            rf"{router_ref}\.(?:get|post|put|patch|delete|all|route)\(\s*['\"]([^'\"]+)['\"]",
            txt,
        ):
            ep = m.group(1)
            mounted.add((prefix.rstrip("/") + ("" if ep == "/" else "/" + ep.lstrip("/"))) or "/")

        return mounted

    return walk(routes_index, "/api", set())


def test_active_cms_sources_columns_exist_in_pg_migrations():
    """Every table.column named in active cms_mapping.json cms_sources must exist in PostgreSQL migrations."""
    import re

    migrations_dir = PRE_MLR_ROOT.parent / "backend" / "src" / "db" / "pg-migrations"
    assert migrations_dir.is_dir(), f"Migrations directory missing: {migrations_dir}"
    tables = _parse_pg_migrations_schema(migrations_dir)

    data = json.loads(MAPPING_FILE.read_text(encoding="utf-8"))
    missing = []
    checked = 0
    for item in data["items"]:
        for src in item.get("cms_sources", []):
            base = re.sub(r"\([^)]*\)", "", src).strip()
            for tbl, col in re.findall(r"\b([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\b", base):
                checked += 1
                t_low, c_low = tbl.lower(), col.lower()
                if t_low not in tables or c_low not in tables[t_low]:
                    missing.append((item["item_number"], f"{t_low}.{c_low}", src))

    assert checked >= 200
    assert not missing, f"Unresolved DDL table.column references in cms_mapping.json: {missing}"


def test_workbook_api_routes_exist_in_mounted_express_routers():
    """Every active /api/... route in v3 workbook must exist in mounted backend Express routers."""
    import openpyxl
    import re

    routes_index = PRE_MLR_ROOT.parent / "backend" / "src" / "routes" / "index.ts"
    assert routes_index.is_file(), f"Backend routes index missing: {routes_index}"
    mounted = _collect_mounted_api_routes(routes_index)
    assert len(mounted) >= 100

    wb = openpyxl.load_workbook(WORKBOOK_FILE, data_only=True)
    route_cells = []
    ws_final = wb["Final 484"]
    for r in range(2, ws_final.max_row + 1):
        val = ws_final.cell(r, 16).value
        if val:
            route_cells.append((f"Final 484!P{r}", str(val)))
    ws_guide = wb["CMS feature guide"]
    for r in range(2, ws_guide.max_row + 1):
        val = ws_guide.cell(r, 3).value
        if val:
            route_cells.append((f"CMS feature guide!C{r}", str(val)))

    missing = []
    checked = 0
    for loc, cell_txt in route_cells:
        for line in cell_txt.splitlines():
            low = line.lower()
            if "does not exist" in low or "no rest route" in low:
                continue
            for m in re.finditer(r"(/api/[A-Za-z0-9_:/-]+)", line):
                rpath = m.group(1).rstrip(").,;")
                checked += 1
                if rpath not in mounted:
                    missing.append((loc, rpath, line))

    assert checked >= 500
    assert not missing, f"Workbook API routes missing from mounted Express routers: {missing}"
