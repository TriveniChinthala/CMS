"""Unit tests for the 108 CMS Integration Checks Mapping loader and startup validation.

Enforces:
- File has exactly 108 entries.
- Every item number is unique.
- Class split matches exactly: A: 4, B: 38, C: 65, D: 1.
- All 12 known providers are valid and represented.
- Every payload_path resolves to a valid root property in cms_context.schema.json.
- Approved assumptions are enforced:
  * Item 207 is Class B and checks briefs.audience.
  * Item 473 is Class D (record only) and never auto-passed.
  * EU/EEA country configuration scope is eu_and_eea (EU-27 + 3 EEA EFTA states).
- Strict CmsMappingValidationError raised on any schema or count violation.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path
import pytest

from mlr_backend.core.cms_mapping import (
    Cms108Mapping,
    Cms108ItemMapping,
    CmsMappingValidationError,
    _resolve_108_mapping_path,
    _resolve_default_mapping_path,
    _resolve_eu_countries_path,
    _resolve_schema_path,
    load_cms_108_mapping,
    validate_cms_108_mapping,
    is_eu_member,
    is_eu_or_eea_member,
    load_eu_configuration,
    KNOWN_PROVIDERS,
    KNOWN_108_CLASSES,
    EXPECTED_108_CLASS_COUNTS,
    EXPECTED_108_COUNT,
)

PRE_MLR_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = PRE_MLR_ROOT.parent
MAPPING_DIR = PRE_MLR_ROOT / "mapping"
WORKBOOK_FILE = MAPPING_DIR / "source" / "MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx"
MAPPING_108_FILE = MAPPING_DIR / "generated" / "cms_item_mapping.json"
SCHEMA_FILE = MAPPING_DIR / "schema" / "cms_context.schema.json"
EU_CONFIG_FILE = MAPPING_DIR / "config" / "eu_countries.json"


def test_cms_108_mapping_loads_successfully():
    """Verify that the official 108 mapping loads cleanly and validates against the schema."""
    mapping = load_cms_108_mapping(MAPPING_108_FILE, SCHEMA_FILE)
    assert len(mapping) == EXPECTED_108_COUNT
    assert mapping.counts_by_class == EXPECTED_108_CLASS_COUNTS


def test_cms_108_item_properties_and_class_split():
    """Verify class breakdown and typed helper properties on Cms108ItemMapping."""
    mapping = load_cms_108_mapping(MAPPING_108_FILE, SCHEMA_FILE)

    a_items = mapping.get_by_class("A")
    b_items = mapping.get_by_class("B")
    c_items = mapping.get_by_class("C")
    d_items = mapping.get_by_class("D")

    assert len(a_items) == 4
    assert len(b_items) == 38
    assert len(c_items) == 65
    assert len(d_items) == 1

    # Check Class A items
    assert set(it.item_number for it in a_items) == {228, 256, 394, 444}
    for it in a_items:
        assert it.is_validator is True
        assert it.is_comparator is False
        assert it.is_evaluator is False
        assert it.is_record_only is False

    # Check Class D item (Item 473 only)
    assert set(it.item_number for it in d_items) == {473}
    it473 = d_items[0]
    assert it473.is_record_only is True
    assert it473.is_validator is False
    assert "never auto-pass" in it473.pre_mlr_action.lower()


def test_all_12_known_providers_represented():
    """Verify all 12 providers are recognized and each services at least one item."""
    mapping = load_cms_108_mapping(MAPPING_108_FILE, SCHEMA_FILE)

    found_providers = set()
    for it in mapping.all_items():
        for p in it.providers:
            assert p in KNOWN_PROVIDERS, f"Unknown provider {p} in item {it.item_number}"
            found_providers.add(p)

    assert found_providers == KNOWN_PROVIDERS, f"Missing providers: {KNOWN_PROVIDERS - found_providers}"

    # Test reverse lookup by provider
    for prov in KNOWN_PROVIDERS:
        items_for_prov = mapping.get_by_provider(prov)
        assert len(items_for_prov) > 0, f"Provider {prov} has 0 mapped items"


def test_approved_assumptions():
    """Verify approved assumptions for Item 207 and Item 473."""
    mapping = load_cms_108_mapping(MAPPING_108_FILE, SCHEMA_FILE)

    # Item 207 assumption: reads briefs.audience else needs_review
    it207 = mapping.get_item(207)
    assert it207 is not None
    assert it207.item_class == "B"
    assert "publishing_channels" in it207.providers

    # Item 473 assumption: record only, never auto-pass
    it473 = mapping.get_item(473)
    assert it473 is not None
    assert it473.item_class == "D"
    assert it473.not_configured_rule == "needs_review (no PI rereview record in database)"


def test_eu_and_eea_country_configuration():
    """Verify EU-27 and EEA EFTA configuration resolution."""
    cfg = load_eu_configuration(EU_CONFIG_FILE)
    assert cfg.get("scope") == "eu_and_eea"
    assert cfg.get("include_eea") is True

    eu_states = cfg.get("eu_member_states", [])
    assert len(eu_states) == 27
    assert "DEU" in eu_states
    assert "FRA" in eu_states
    assert "IND" not in eu_states
    assert "USA" not in eu_states

    eea_states = cfg.get("eea_efta_states", [])
    assert set(eea_states) == {"ISL", "LIE", "NOR"}

    # Helper function checks
    assert is_eu_member("DEU") is True
    assert is_eu_member("deu") is True  # case-insensitive
    assert is_eu_member("NOR") is False  # Norway is EEA, not EU
    assert is_eu_or_eea_member("NOR") is True
    assert is_eu_or_eea_member("ISL") is True
    assert is_eu_or_eea_member("LIE") is True
    assert is_eu_or_eea_member("IND") is False
    assert is_eu_or_eea_member(None) is False


def test_startup_validation_rejects_invalid_count():
    """Startup validation must raise CmsMappingValidationError if item count != 108."""
    with open(MAPPING_108_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)

    # Remove one item (107 items)
    items_copy = copy.deepcopy(data["items"][:-1])
    with pytest.raises(CmsMappingValidationError, match="Expected exactly 108 items"):
        validate_cms_108_mapping(items_copy, SCHEMA_FILE)


def test_startup_validation_rejects_duplicate_items():
    """Startup validation must raise error if duplicate item numbers exist."""
    with open(MAPPING_108_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)

    items_copy = copy.deepcopy(data["items"])
    # Duplicate first item
    items_copy[1] = copy.deepcopy(items_copy[0])
    with pytest.raises(CmsMappingValidationError, match="Duplicate item numbers"):
        validate_cms_108_mapping(items_copy, SCHEMA_FILE)


def test_startup_validation_rejects_unknown_class():
    """Startup validation must raise error if an item has an illegal class."""
    with open(MAPPING_108_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)

    items_copy = copy.deepcopy(data["items"])
    items_copy[0]["class"] = "Z"
    with pytest.raises(CmsMappingValidationError, match="invalid class 'Z'"):
        validate_cms_108_mapping(items_copy, SCHEMA_FILE)


def test_startup_validation_rejects_class_count_mismatch():
    """Startup validation must raise error if class counts do not match A=4, B=38, C=65, D=1."""
    with open(MAPPING_108_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)

    items_copy = copy.deepcopy(data["items"])
    # Change one B item to A
    for it in items_copy:
        if it["class"] == "B":
            it["class"] = "A"
            break

    with pytest.raises(CmsMappingValidationError, match="Class A count mismatch"):
        validate_cms_108_mapping(items_copy, SCHEMA_FILE)


def test_startup_validation_rejects_unknown_provider():
    """Startup validation must raise error if an unknown provider is referenced."""
    with open(MAPPING_108_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)

    items_copy = copy.deepcopy(data["items"])
    items_copy[0]["providers"] = ["fictional_provider_xyz"]
    with pytest.raises(CmsMappingValidationError, match="unknown provider 'fictional_provider_xyz'"):
        validate_cms_108_mapping(items_copy, SCHEMA_FILE)


def test_startup_validation_rejects_invalid_payload_path():
    """Startup validation must raise error if payload_path does not exist in schema."""
    with open(MAPPING_108_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)

    items_copy = copy.deepcopy(data["items"])
    items_copy[0]["payload_path"] = "cms_context.non_existent_property.foo"
    with pytest.raises(CmsMappingValidationError, match="references root 'non_existent_property' which does not exist"):
        validate_cms_108_mapping(items_copy, SCHEMA_FILE)


def test_eu_countries_sync_with_typescript_config():
    """Verify that backend/src/config/euCountries.ts and pre_mlr_review/mapping/config/eu_countries.json match exactly."""
    import re
    ts_file = REPO_ROOT / "backend" / "src" / "config" / "euCountries.ts"
    assert ts_file.exists(), f"euCountries.ts not found at {ts_file}"

    with open(EU_CONFIG_FILE, "r", encoding="utf-8") as f:
        json_cfg = json.load(f)

    ts_content = ts_file.read_text(encoding="utf-8")

    eu_match = re.search(r"export const EU_MEMBER_STATES[^=]*=\s*\[(.*?)\]\s*as const", ts_content, re.DOTALL)
    assert eu_match, "Could not find EU_MEMBER_STATES in euCountries.ts"
    ts_eu = [c.strip().strip('"').strip("'") for c in eu_match.group(1).split(",") if c.strip()]

    eea_match = re.search(r"export const EEA_EFTA_STATES[^=]*=\s*\[(.*?)\]\s*as const", ts_content, re.DOTALL)
    assert eea_match, "Could not find EEA_EFTA_STATES in euCountries.ts"
    ts_eea = [c.strip().strip('"').strip("'") for c in eea_match.group(1).split(",") if c.strip()]

    assert ts_eu == json_cfg["eu_member_states"], f"EU member states differ: TS={ts_eu} vs JSON={json_cfg['eu_member_states']}"
    assert ts_eea == json_cfg["eea_efta_states"], f"EEA EFTA states differ: TS={ts_eea} vs JSON={json_cfg['eea_efta_states']}"
    assert (ts_eu + ts_eea) == json_cfg["all_matching_states"], "Combined EU+EEA lists differ"


def test_committed_json_equals_generator_output():
    """Verify that committed pre_mlr_review/mapping/generated/cms_item_mapping.json matches v3 workbook generator output."""
    import sys
    scripts_dir = MAPPING_DIR / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))

    from regenerate_cms_item_mapping import build_cms_108_mapping_dict

    assert WORKBOOK_FILE.exists(), f"Authoritative workbook missing at {WORKBOOK_FILE}"
    generated = build_cms_108_mapping_dict(wb_path=WORKBOOK_FILE, routing_json_path=MAPPING_108_FILE)

    with open(MAPPING_108_FILE, "r", encoding="utf-8") as f:
        committed = json.load(f)

    assert committed == generated, "Committed cms_item_mapping.json differs from generator output!"


def test_mapping_layout_paths_exist_and_no_stale_copies():
    """Verify canonical paths under pre_mlr_review/mapping/ exist and old duplicate locations are clean."""
    required_paths = [
        MAPPING_DIR / "README.md",
        WORKBOOK_FILE,
        SCHEMA_FILE,
        EU_CONFIG_FILE,
        MAPPING_108_FILE,
        MAPPING_DIR / "generated" / "cms_mapping.json",
        MAPPING_DIR / "docs" / "cms_technical_mapping.md",
        MAPPING_DIR / "scripts" / "build_cms_mapping.py",
        MAPPING_DIR / "scripts" / "regenerate_cms_item_mapping.py",
        MAPPING_DIR / "archive" / "ARCHIVE_NOTES.md",
    ]
    for path in required_paths:
        assert path.exists(), f"Expected canonical mapping artifact missing: {path}"

    # Runtime resolvers must point to pre_mlr_review/mapping/ regardless of CWD
    assert _resolve_default_mapping_path() == MAPPING_DIR / "generated" / "cms_mapping.json"
    assert _resolve_108_mapping_path() == MAPPING_108_FILE
    assert _resolve_schema_path() == SCHEMA_FILE
    assert _resolve_eu_countries_path() == EU_CONFIG_FILE

    # Stale copies outside pre_mlr_review/mapping/ must not exist
    stale_paths = [
        PRE_MLR_ROOT / "config" / "cms_mapping.json",
        PRE_MLR_ROOT / "config" / "cms_item_mapping.json",
        PRE_MLR_ROOT / "config" / "eu_countries.json",
        REPO_ROOT / "docs" / "MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx",
        REPO_ROOT / "docs" / "cms_context.schema.json",
        REPO_ROOT / "scripts" / "build-cms-mapping.py",
        REPO_ROOT / "scripts" / "regenerate_cms_item_mapping.py",
        REPO_ROOT / "scripts" / "mapping_16_cols.json",
    ]
    for stale in stale_paths:
        assert not stale.exists(), f"Stale copy still present at old path: {stale}"


def test_startup_validation_rejects_nested_invalid_payload_path():
    """Recursive schema validation must reject non-existent nested fields and unmapped sections."""
    with open(MAPPING_108_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)

    bad_cases = [
        ("cms_context.brand_design.type_sizes", "references nested field 'type_sizes'"),
        ("cms_context.pi.sections.FAKE.content", "references nested field 'FAKE'"),
        ("cms_context.claims.items.efficacy_claims", "references nested field 'efficacy_claims'"),
        ("cms_context.assets.items.dimensions", "references nested field 'dimensions'"),
    ]
    for bad_path, expected_msg in bad_cases:
        items_copy = copy.deepcopy(data["items"])
        items_copy[0]["payload_path"] = bad_path
        with pytest.raises(CmsMappingValidationError, match=expected_msg):
            validate_cms_108_mapping(items_copy, SCHEMA_FILE)


def test_all_108_payload_paths_resolve_explicitly_in_schema():
    """All 108 items must resolve every nested segment via explicit properties in cms_context.schema.json."""
    with open(MAPPING_108_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)
    validate_cms_108_mapping(data["items"], SCHEMA_FILE)



