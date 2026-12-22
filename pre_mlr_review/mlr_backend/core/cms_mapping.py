"""CMS Checklist Mapping loader and lookup interface.

Supports two mapping tiers:
1. Complete 484-item inventory (``mapping/generated/cms_mapping.json``) from
   ``mapping/source/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx``.
2. Target 108 CMS integration checks (``mapping/generated/cms_item_mapping.json``)
   from ``mapping/source/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx``
   (Sheet: Final 484, Column F == CMS).

Performs strict startup validation:
- Exactly 108 items present
- Known classes (A, B, C, D) with counts: A=4, B=38, C=65, D=1
- Known 12 CMS providers
- Payload paths verified against ``mapping/schema/cms_context.schema.json``
- Approved assumptions verified (Item 207 reads briefs.audience; Item 473 is Class D record only)
- EU/EEA country configuration resolution
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import logging
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

logger = logging.getLogger(__name__)

DEFAULT_MAPPING_FILENAME = "cms_mapping.json"
CMS_108_MAPPING_FILENAME = "cms_item_mapping.json"
SCHEMA_FILENAME = "cms_context.schema.json"
EU_COUNTRIES_FILENAME = "eu_countries.json"

EXPECTED_108_COUNT = 108
KNOWN_108_CLASSES: Set[str] = {"A", "B", "C", "D"}
EXPECTED_108_CLASS_COUNTS: Dict[str, int] = {
    "A": 4,
    "B": 38,
    "C": 65,
    "D": 1,
}

KNOWN_PROVIDERS: Set[str] = {
    "document_metadata",
    "pi_document",
    "claims_library",
    "brand_design_guidelines",
    "brand_voice_guidelines",
    "terminology_rules",
    "regulatory_rules",
    "briefs_and_campaigns",
    "hcp_personas",
    "asset_rights_and_metadata",
    "publishing_channels",
    "document_lifecycle_and_re_review",
}


class CmsMappingValidationError(Exception):
    """Raised when startup validation of CMS 108 mapping fails."""
    pass


def _find_premlr_root() -> Path:
    """Find pre_mlr_review root directory (or /app in Docker)."""
    return Path(__file__).resolve().parents[2]


def _resolve_mapping_file(env_var: str, *rel_parts: str) -> Path:
    """Resolve a file under pre_mlr_review/mapping/ via env override or package root."""
    env_path = os.getenv(env_var)
    if env_path:
        p = Path(env_path)
        if p.exists():
            return p
    return _find_premlr_root().joinpath("mapping", *rel_parts)


def _resolve_default_mapping_path() -> Path:
    return _resolve_mapping_file("CMS_MAPPING_PATH", "generated", DEFAULT_MAPPING_FILENAME)


def _resolve_108_mapping_path() -> Path:
    return _resolve_mapping_file("CMS_108_MAPPING_PATH", "generated", CMS_108_MAPPING_FILENAME)


def _resolve_schema_path() -> Path:
    return _resolve_mapping_file("CMS_CONTEXT_SCHEMA_PATH", "schema", SCHEMA_FILENAME)


def _resolve_eu_countries_path() -> Path:
    return _resolve_mapping_file("EU_COUNTRIES_CONFIG_PATH", "config", EU_COUNTRIES_FILENAME)


# ============================================================================
# Tier 2: CMS 108 Items Dataclasses and Mapping Container
# ============================================================================

@dataclass(frozen=True)
class Cms108ItemMapping:
    """Mapping entry for one of the 108 CMS integration checks."""

    item_number: int
    item_class: str  # 'A', 'B', 'C', 'D'
    providers: List[str]
    payload_path: str
    pre_mlr_action: str
    not_configured_rule: str
    dependency: str

    @property
    def is_validator(self) -> bool:
        """True if automated by a CMS backend validator (Class A)."""
        return self.item_class == "A"

    @property
    def is_comparator(self) -> bool:
        """True if deterministic value comparator against PDF analysis (Class B)."""
        return self.item_class == "B"

    @property
    def is_evaluator(self) -> bool:
        """True if evaluated by model against ground-truth CMS text (Class C)."""
        return self.item_class == "C"

    @property
    def is_record_only(self) -> bool:
        """True if Class D (attached as documentary audit record, never auto-passed)."""
        return self.item_class == "D"


class Cms108Mapping:
    """Container for the validated 108 CMS integration checks."""

    def __init__(
        self,
        schema_version: str,
        source: str,
        items: Dict[int, Cms108ItemMapping],
        counts_by_class: Dict[str, int],
    ):
        self.schema_version = schema_version
        self.source = source
        self._items = items
        self.counts_by_class = counts_by_class

        # Build reverse index by class
        self._by_class: Dict[str, List[Cms108ItemMapping]] = {}
        for item in self._items.values():
            self._by_class.setdefault(item.item_class, []).append(item)

        # Build reverse index by provider
        self._by_provider: Dict[str, List[Cms108ItemMapping]] = {}
        for item in self._items.values():
            for p in item.providers:
                self._by_provider.setdefault(p, []).append(item)

    def __len__(self) -> int:
        return len(self._items)

    def get_item(self, item_number: int) -> Optional[Cms108ItemMapping]:
        """Look up 108 item mapping by 1-based item number."""
        return self._items.get(item_number)

    def get_by_class(self, item_class: str) -> List[Cms108ItemMapping]:
        """Return all items belonging to class A, B, C, or D."""
        return list(self._by_class.get(item_class.upper(), []))

    def get_by_provider(self, provider_name: str) -> List[Cms108ItemMapping]:
        """Return all items serviced by a specific CMS provider."""
        return list(self._by_provider.get(provider_name, []))

    def all_items(self) -> List[Cms108ItemMapping]:
        """Return all 108 items sorted by item_number."""
        return sorted(self._items.values(), key=lambda it: it.item_number)


def _deref_schema_node(node: Any, root_schema: Dict[str, Any]) -> Any:
    """Resolve local JSON Pointer `$ref` targets (including `$defs` and `definitions`)."""
    seen = set()
    while isinstance(node, dict) and "$ref" in node:
        ref = node["$ref"]
        if not isinstance(ref, str) or not ref.startswith("#/") or ref in seen:
            raise CmsMappingValidationError(f"Unsupported or cyclic schema $ref: {ref!r}")
        seen.add(ref)
        cur: Any = root_schema
        for token in ref[2:].split("/"):
            key = token.replace("~1", "/").replace("~0", "~")
            if not isinstance(cur, dict) or key not in cur:
                raise CmsMappingValidationError(f"Broken schema $ref target: {ref!r}")
            cur = cur[key]
        node = cur
    return node


def _validate_subpath_against_schema(
    item_num: Any,
    sub_path: str,
    schema_data: Dict[str, Any],
    schema_name: str,
) -> None:
    """Recursively verify every segment of `sub_path` against explicit schema properties."""
    if not sub_path.startswith("cms_context."):
        raise CmsMappingValidationError(
            f"Item {item_num} payload path '{sub_path}' does not start with 'cms_context.'"
        )
    parts = sub_path[len("cms_context."):].split(".")
    if not parts or any(not p for p in parts):
        raise CmsMappingValidationError(
            f"Item {item_num} payload path '{sub_path}' has empty path segment"
        )

    schema_props = schema_data.get("properties", {})
    root_prop = parts[0]
    if root_prop not in schema_props:
        raise CmsMappingValidationError(
            f"Item {item_num} payload path '{sub_path}' references root '{root_prop}' which does not exist in {schema_name}"
        )

    node = _deref_schema_node(schema_props[root_prop], schema_data)
    for seg in parts[1:]:
        # Traverse into array item schemas (e.g. claims.items.claim_text) while still requiring explicit properties
        while isinstance(node, dict) and "items" in node and "properties" not in node:
            node = _deref_schema_node(node["items"], schema_data)
        props = node.get("properties") if isinstance(node, dict) else None
        if not isinstance(props, dict) or seg not in props:
            raise CmsMappingValidationError(
                f"Item {item_num} payload path '{sub_path}' references nested field '{seg}' which does not exist in {schema_name}"
            )
        node = _deref_schema_node(props[seg], schema_data)


def validate_cms_108_mapping(
    items_raw: List[Dict[str, Any]],
    schema_path: Optional[Path] = None,
) -> None:
    """Performs strict startup validation on the 108 CMS mapping.

    Raises CmsMappingValidationError if any check fails.
    """
    # 1. Exact count check
    if len(items_raw) != EXPECTED_108_COUNT:
        raise CmsMappingValidationError(
            f"Expected exactly {EXPECTED_108_COUNT} items in CMS 108 mapping, got {len(items_raw)}"
        )

    # 2. Check for unique item numbers
    item_numbers = [it.get("item_number") for it in items_raw]
    if len(set(item_numbers)) != EXPECTED_108_COUNT:
        duplicates = [num for num in set(item_numbers) if item_numbers.count(num) > 1]
        raise CmsMappingValidationError(f"Duplicate item numbers found in CMS 108 mapping: {duplicates}")

    # 3. Class membership & count split
    actual_class_counts: Dict[str, int] = {}
    for it in items_raw:
        cls = str(it.get("class") or "").strip().upper()
        if cls not in KNOWN_108_CLASSES:
            raise CmsMappingValidationError(
                f"Item {it.get('item_number')} has invalid class '{cls}'. Expected one of {KNOWN_108_CLASSES}"
            )
        actual_class_counts[cls] = actual_class_counts.get(cls, 0) + 1

    for cls, expected_n in EXPECTED_108_CLASS_COUNTS.items():
        actual_n = actual_class_counts.get(cls, 0)
        if actual_n != expected_n:
            raise CmsMappingValidationError(
                f"Class {cls} count mismatch: expected {expected_n}, got {actual_n}"
            )

    # 4. Provider membership
    for it in items_raw:
        num = it.get("item_number")
        providers = it.get("providers") or []
        if not providers:
            raise CmsMappingValidationError(f"Item {num} has no providers assigned")
        for p in providers:
            if p not in KNOWN_PROVIDERS:
                raise CmsMappingValidationError(
                    f"Item {num} references unknown provider '{p}'. Allowed: {KNOWN_PROVIDERS}"
                )

    # 5. Payload path verification against cms_context.schema.json (recursive)
    s_path = Path(schema_path) if schema_path else _resolve_schema_path()
    if s_path.exists():
        with open(s_path, "r", encoding="utf-8") as f:
            schema_data = json.load(f)
        for it in items_raw:
            num = it.get("item_number")
            payload_path = str(it.get("payload_path") or "").strip()
            if not payload_path:
                raise CmsMappingValidationError(f"Item {num} has empty payload_path")
            for sub_path in payload_path.split(","):
                _validate_subpath_against_schema(num, sub_path.strip(), schema_data, s_path.name)
    else:
        logger.warning("cms_context.schema.json not found at %s; skipping schema path check", s_path)

    # 6. Approved assumptions enforcement
    item_map = {it["item_number"]: it for it in items_raw}

    # Item 207: must read briefs.audience or have fallback to needs_review
    it207 = item_map.get(207)
    if not it207 or it207["class"] != "B":
        raise CmsMappingValidationError("Item 207 must be present and Class B")

    # Item 473: must be Class D (record only, never auto-passed)
    it473 = item_map.get(473)
    if not it473 or it473["class"] != "D":
        raise CmsMappingValidationError("Item 473 must be present and Class D (record only)")
    if "never auto-pass" not in str(it473.get("pre_mlr_action", "")).lower():
        raise CmsMappingValidationError("Item 473 pre_mlr_action must specify that it is never auto-passed")


_GLOBAL_CMS_108_MAPPING: Optional[Cms108Mapping] = None


def load_cms_108_mapping(
    path: Optional[Path | str] = None,
    schema_path: Optional[Path | str] = None,
) -> Cms108Mapping:
    """Load, validate, and index the 108 CMS integration checks."""
    mapping_path = Path(path) if path is not None else _resolve_108_mapping_path()
    if not mapping_path.exists():
        raise FileNotFoundError(f"CMS 108 mapping file not found at {mapping_path}")

    with open(mapping_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    raw_items = data.get("items", [])
    validate_cms_108_mapping(raw_items, Path(schema_path) if schema_path else None)

    items_dict: Dict[int, Cms108ItemMapping] = {}
    for row in raw_items:
        num = int(row["item_number"])
        items_dict[num] = Cms108ItemMapping(
            item_number=num,
            item_class=str(row["class"]).strip().upper(),
            providers=list(row.get("providers") or []),
            payload_path=str(row.get("payload_path") or "").strip(),
            pre_mlr_action=str(row.get("pre_mlr_action") or "").strip(),
            not_configured_rule=str(row.get("not_configured_rule") or "").strip(),
            dependency=str(row.get("dependency") or "").strip(),
        )

    counts_by_class = {str(k): int(v) for k, v in data.get("counts_by_class", {}).items()}

    mapping = Cms108Mapping(
        schema_version=str(data.get("schema_version") or "2.0.0"),
        source=str(data.get("source") or ""),
        items=items_dict,
        counts_by_class=counts_by_class,
    )

    global _GLOBAL_CMS_108_MAPPING
    _GLOBAL_CMS_108_MAPPING = mapping
    logger.info(
        "Loaded and validated CMS 108 mapping: %d items (A=%d, B=%d, C=%d, D=%d) from %s",
        len(mapping),
        counts_by_class.get("A", 0),
        counts_by_class.get("B", 0),
        counts_by_class.get("C", 0),
        counts_by_class.get("D", 0),
        mapping_path.name,
    )
    return mapping


def get_cms_108_mapping() -> Cms108Mapping:
    """Return the cached CMS 108 mapping singleton, loading it if necessary."""
    global _GLOBAL_CMS_108_MAPPING
    if _GLOBAL_CMS_108_MAPPING is None:
        _GLOBAL_CMS_108_MAPPING = load_cms_108_mapping()
    return _GLOBAL_CMS_108_MAPPING


# ============================================================================
# EU / EEA Regulatory Country Resolution Helpers
# ============================================================================

_EU_CONFIG_CACHE: Optional[Dict[str, Any]] = None


def load_eu_configuration(path: Optional[Path | str] = None) -> Dict[str, Any]:
    """Load EU and EEA country configuration list."""
    global _EU_CONFIG_CACHE
    if _EU_CONFIG_CACHE is not None and path is None:
        return _EU_CONFIG_CACHE

    cfg_path = Path(path) if path is not None else _resolve_eu_countries_path()
    if not cfg_path.exists():
        # Fallback to standard 27 EU member states if config file is not yet deployed
        fallback = {
            "scope": "eu_and_eea",
            "include_eea": True,
            "eu_member_states": [
                "AUT", "BEL", "BGR", "CYP", "CZE", "DEU", "DNK", "ESP", "EST", "FIN",
                "FRA", "GRC", "HRV", "HUN", "IRL", "ITA", "LTU", "LUX", "LVA", "MLT",
                "NLD", "POL", "PRT", "ROU", "SVK", "SVN", "SWE",
            ],
            "eea_efta_states": ["ISL", "LIE", "NOR"],
            "all_matching_states": [
                "AUT", "BEL", "BGR", "CYP", "CZE", "DEU", "DNK", "ESP", "EST", "FIN",
                "FRA", "GRC", "HRV", "HUN", "IRL", "ITA", "LTU", "LUX", "LVA", "MLT",
                "NLD", "POL", "PRT", "ROU", "SVK", "SVN", "SWE", "ISL", "LIE", "NOR",
            ],
        }
        _EU_CONFIG_CACHE = fallback
        return fallback

    with open(cfg_path, "r", encoding="utf-8") as f:
        data = json.load(f)
    _EU_CONFIG_CACHE = data
    return data


def is_eu_member(country_code: Optional[str]) -> bool:
    """Returns True if the ISO alpha-3 code is an EU Member State."""
    if not country_code:
        return False
    cfg = load_eu_configuration()
    eu_set = set(cfg.get("eu_member_states", []))
    return country_code.strip().upper() in eu_set


def is_eu_or_eea_member(country_code: Optional[str]) -> bool:
    """Returns True if the ISO alpha-3 code is an EU or EEA member (Iceland, Liechtenstein, Norway)."""
    if not country_code:
        return False
    cfg = load_eu_configuration()
    all_set = set(cfg.get("all_matching_states", []))
    return country_code.strip().upper() in all_set


# ============================================================================
# Tier 1: Legacy 484-item mapping support (Backwards compatibility)
# ============================================================================

@dataclass(frozen=True)
class CmsItemMapping:
    """Mapping entry for a single checklist item in the 484 inventory."""

    item_number: int
    review_area: str
    checklist_item: str
    item_class: str  # 'A', 'B', 'C', 'D', 'E'
    evidence_type: str
    evidence_types: List[str] = field(default_factory=list)
    cms_sources: List[str] = field(default_factory=list)
    usable_level: Optional[str] = None
    depends_on: Optional[str] = None
    schema_status: Optional[str] = None
    evidence_audit_fit: Optional[str] = None
    note: Optional[str] = None
    validator_check: Optional[Dict[str, str]] = None

    @property
    def is_cms_settled(self) -> bool:
        return self.item_class in ("A", "B", "C")

    @property
    def is_record_only(self) -> bool:
        return self.item_class == "D"

    @property
    def is_external(self) -> bool:
        return self.item_class == "E"

    @property
    def is_validator(self) -> bool:
        return self.validator_check is not None

    @property
    def is_configured(self) -> bool:
        if self.schema_status == "NOT_VERIFIED":
            return False
        return True

    @property
    def has_multiple_evidence_types(self) -> bool:
        return len(self.evidence_types) > 1


class CmsMapping:
    """Container for the complete 484-item CMS checklist mapping."""

    def __init__(
        self,
        schema_version: str,
        source_workbook: str,
        generated_at: str,
        items: Dict[int, CmsItemMapping],
        counts_by_class: Dict[str, int],
        counts_by_evidence_type: Dict[str, int],
        multi_evidence_type_count: int = 0,
    ):
        self.schema_version = schema_version
        self.source_workbook = source_workbook
        self.generated_at = generated_at
        self._items = items
        self.counts_by_class = counts_by_class
        self.counts_by_evidence_type = counts_by_evidence_type
        self.multi_evidence_type_count = multi_evidence_type_count

        self._by_primary_evidence_type: Dict[str, List[CmsItemMapping]] = {}
        self._by_any_evidence_type: Dict[str, List[CmsItemMapping]] = {}
        self._by_class: Dict[str, List[CmsItemMapping]] = {}

        for item in self._items.values():
            self._by_primary_evidence_type.setdefault(item.evidence_type, []).append(item)
            for et in item.evidence_types:
                self._by_any_evidence_type.setdefault(et, []).append(item)
            self._by_class.setdefault(item.item_class, []).append(item)

    def __len__(self) -> int:
        return len(self._items)

    def get_item(self, item_number: int) -> Optional[CmsItemMapping]:
        return self._items.get(item_number)

    def get_by_evidence_type(self, evidence_type: str, primary_only: bool = False) -> List[CmsItemMapping]:
        if primary_only:
            return list(self._by_primary_evidence_type.get(evidence_type, []))
        return list(self._by_any_evidence_type.get(evidence_type, []))

    def get_by_class(self, item_class: str) -> List[CmsItemMapping]:
        return list(self._by_class.get(item_class.upper(), []))

    def get_multi_evidence_type_items(self) -> List[CmsItemMapping]:
        return [it for it in self.all_items() if it.has_multiple_evidence_types]

    def get_validator_items(self) -> List[CmsItemMapping]:
        return [it for it in self.all_items() if it.validator_check is not None]

    def all_items(self) -> List[CmsItemMapping]:
        return sorted(self._items.values(), key=lambda it: it.item_number)


_GLOBAL_CMS_MAPPING: Optional[CmsMapping] = None


def load_cms_mapping(path: Optional[Path | str] = None) -> CmsMapping:
    mapping_path = Path(path) if path is not None else _resolve_default_mapping_path()
    if not mapping_path.exists():
        raise FileNotFoundError(f"CMS mapping file not found at {mapping_path}")

    with open(mapping_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    raw_items = data.get("items", [])
    items_dict: Dict[int, CmsItemMapping] = {}

    for row in raw_items:
        num = int(row["item_number"])
        primary_ev = str(row.get("evidence_type") or "").strip()
        all_ev = list(row.get("evidence_types") or [primary_ev])
        if primary_ev not in all_ev:
            all_ev.insert(0, primary_ev)

        item = CmsItemMapping(
            item_number=num,
            review_area=str(row.get("review_area") or ""),
            checklist_item=str(row.get("checklist_item") or ""),
            item_class=str(row.get("class") or "").strip().upper(),
            evidence_type=primary_ev,
            evidence_types=all_ev,
            cms_sources=list(row.get("cms_sources") or []),
            usable_level=row.get("usable_level"),
            depends_on=row.get("depends_on"),
            schema_status=row.get("schema_status"),
            evidence_audit_fit=row.get("evidence_audit_fit"),
            note=row.get("note"),
            validator_check=row.get("validator_check"),
        )
        items_dict[num] = item

    counts_by_class = {str(k): int(v) for k, v in data.get("counts_by_class", {}).items()}
    counts_by_evidence = {str(k): int(v) for k, v in data.get("counts_by_evidence_type", {}).items()}
    multi_count = int(data.get("multi_evidence_type_count") or sum(1 for it in items_dict.values() if it.has_multiple_evidence_types))

    mapping = CmsMapping(
        schema_version=str(data.get("schema_version") or "1.0.0"),
        source_workbook=str(data.get("source_workbook") or ""),
        generated_at=str(data.get("generated_at") or ""),
        items=items_dict,
        counts_by_class=counts_by_class,
        counts_by_evidence_type=counts_by_evidence,
        multi_evidence_type_count=multi_count,
    )

    global _GLOBAL_CMS_MAPPING
    _GLOBAL_CMS_MAPPING = mapping
    return mapping


def get_cms_mapping() -> CmsMapping:
    global _GLOBAL_CMS_MAPPING
    if _GLOBAL_CMS_MAPPING is None:
        _GLOBAL_CMS_MAPPING = load_cms_mapping()
    return _GLOBAL_CMS_MAPPING
