# Pre-MLR <-> CMS 484-Check Mapping Hub

> **Branch:** `organize-mapping-in-pre-mlr-review`
> **Authoritative Single Source of Truth:** [`source/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx`](source/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx) (sheet `Final 484`)
> **Related Plan & Result Docs:** [`Integration_Documents/19_Mapping_Reorganization_Plan.md`](../../Integration_Documents/19_Mapping_Reorganization_Plan.md) | [`Integration_Documents/20_Mapping_Reorganization_Result.md`](../../Integration_Documents/20_Mapping_Reorganization_Result.md)

---

## 1. Index (`pre_mlr_review/mapping/`)

| Path | Role |
| :--- | :--- |
| [`source/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx`](source/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx) | Single authoritative `v3` workbook defining all `484` checklist items (`Final 484` + `CMS feature guide` + `Classification changes` + `Name corrections` + `Changes and actions` + `Summary`). |
| [`schema/cms_context.schema.json`](schema/cms_context.schema.json) | Formal JSON Schema contract (`draft-07`) for the `cms_context` runtime payload sent from CMS to Pre-MLR. |
| [`generated/cms_mapping.json`](generated/cms_mapping.json) | Deterministically generated `484`-item inventory covering every Class (`A:4, B:38, C:65, D:39, E:338`) and `evidence_type`. |
| [`generated/cms_item_mapping.json`](generated/cms_item_mapping.json) | Deterministically generated `108`-item CMS integration routing map (`Checked in == "CMS"`: `A:4, B:38, C:65, D:1 [#473]`) with provider names, `payload_path`, `pre_mlr_action`, `not_configured_rule`, and `dependency`. |
| [`config/eu_countries.json`](config/eu_countries.json) | Regulatory region configuration (`27` EU member states + `3` EEA EFTA states = `30` alpha-3 codes). Synced with [`backend/src/config/euCountries.ts`](../../backend/src/config/euCountries.ts) via tests on both sides. |
| [`docs/cms_technical_mapping.md`](docs/cms_technical_mapping.md) | Technical design specification covering the 12 modular CMS providers, PI section resolution rules, Class A aggregation, and fallback/weak mappings. |
| [`scripts/build_cms_mapping.py`](scripts/build_cms_mapping.py) | Parses `v3` `Final 484` and generates `generated/cms_mapping.json`. Wrappers: [`build-cms-mapping`](scripts/build-cms-mapping), [`build-cms-mapping.ps1`](scripts/build-cms-mapping.ps1). |
| [`scripts/regenerate_cms_item_mapping.py`](scripts/regenerate_cms_item_mapping.py) | Validates/regenerates `generated/cms_item_mapping.json` against `v3` `Final 484` (`Column F == "CMS"`), accepting an optional `--csv` routing override or preserving existing routing metadata. |
| [`scripts/analyze_mapping.py`](scripts/analyze_mapping.py) | Diagnostic CLI comparing `v3` `Final 484` (`CMS` rows) against `mlr_backend/agents/checklist_registry.json`. |
| [`archive/`](archive/ARCHIVE_NOTES.md) | Archived legacy generators, broken/stale `mapping_16_cols.json`, historical `generate_doc_02..10.py`, and orphan Excel lockfile (`~$MLR_CMS_final_changes_v3.xlsx`). Zero deletions. |

---

## 2. How to Regenerate & Validate

All commands work regardless of current working directory (scripts and runtime loaders resolve paths relative to `__file__`):

```powershell
# Run from CMS_dev repo root:
# 1. Regenerate full 484-item mapping JSON from v3 workbook
.\pre_mlr_review\.venv\Scripts\python.exe pre_mlr_review/mapping/scripts/build_cms_mapping.py

# Or via wrapper (bash / PowerShell):
./pre_mlr_review/mapping/scripts/build-cms-mapping
.\pre_mlr_review\mapping\scripts\build-cms-mapping.ps1

# 2. Validate (dry-run) or rewrite 108-item routing JSON against v3 workbook
.\pre_mlr_review\.venv\Scripts\python.exe pre_mlr_review/mapping/scripts/regenerate_cms_item_mapping.py --write
# Optional if updating routing metadata from a CSV:
# ... regenerate_cms_item_mapping.py --csv path/to/routing.csv --write

# 3. Run Python mapping, drift, path-existence, and Stage 3 tests
cd pre_mlr_review
.\.venv\Scripts\python.exe -B -m pytest -p no:cacheprovider tests/test_cms_108_mapping.py tests/test_cms_mapping.py tests/test_stage3_premlr_request_handling.py -v

# 4. Run CMS backend provider contract & EU-sync test (works from repo root OR backend/)
cd backend
.\node_modules\.bin\tsx --test tests/complianceProviderContract.test.ts
```

---

## 3. End-to-End Trace (`1..484`)

```text
v3 Workbook: mapping/source/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx [Sheet: Final 484, items 1..484]
  │
  ├──▶ [484 items total] (scripts/build_cms_mapping.py)
  │       └─▶ mapping/generated/cms_mapping.json
  │             ├─ Class A (4 items: 228, 256, 394, 444)       -> evidence_type = "validator"        (Checked in = CMS)
  │             ├─ Class B (38 items)                           -> deterministic comparators        (Checked in = CMS)
  │             ├─ Class C (65 items)                           -> model eval vs CMS ground truth   (Checked in = CMS)
  │             ├─ Class D (39 items: #473 Checked in = CMS;    -> record_only
  │             │          38 items = "CMS (record exists only)")
  │             └─ Class E (338 items: 81 Source documents +      -> not_cms
  │                        257 Material itself / manual review)
  │
  └──▶ [108 "Checked in == CMS" subset: A:4 + B:38 + C:65 + D:1 (#473)]
          └─▶ mapping/generated/cms_item_mapping.json
                ├─ Contract: mapping/schema/cms_context.schema.json + mapping/config/eu_countries.json
                ├─ CMS Producers (Node/TS in backend/): 3 Stage 2 providers implemented (51 items / 56 refs);
                │   9 Stage 3B providers pending (57 items / 60 refs)
                ├─ Runtime Loader: pre_mlr_review/mlr_backend/core/cms_mapping.py
                ├─ Registry Join: pre_mlr_review/mlr_backend/core/cms_feature_mapping.py
                │     joins 108 CMS items ──▶ pre_mlr_review/mlr_backend/agents/checklist_registry.json (items 1..484 -> 57 agents)
                └─ Execution Handler: pre_mlr_review/mlr_backend/core/cms_request_handler.py
```

## CMS runtime lookup

For a CMS-routed check, `generated/cms_item_mapping.json` supplies the provider name and the exact `cms_context` payload path. The CMS backend resolves the current document through tenant-scoped queries, then loads the provider data live for that document, brand, and country. It sends the composed context and four-state provider status to Pre-MLR. Missing, unavailable, or incomplete CMS configuration is not replaced with a default: the request handler returns `NEEDS_REVIEW`; record-only checks are attached as audit data and never auto-pass.

Assets are resolved from the document's direct assets, its `document_versions`, and active DAM `asset_usage` links. The complete implementation/audit report is [`Integration_Documents/28_CMS_Engine_Report.md`](../../Integration_Documents/28_CMS_Engine_Report.md).

---

## 4. Related Non-Mapping Components Outside `pre_mlr_review/mapping/`

- **`pre_mlr_review/mlr_backend/agents/checklist_registry.json`** (+ `pre_mlr_review/documents/MLR_Agent_Consolidation_57agents.xlsx`, `pre_mlr_review/scripts/build_checklist_registry.py`): Pre-MLR's internal 484-item to 57-agent assignment registry loaded alongside `mlr_backend/agents/checklist_registry.py`.
- **`pre_mlr_review/config/settings.yaml`**: Non-mapping service runtime configuration (`Settings`).
- **`backend/src/config/euCountries.ts`**, **`backend/src/services/compliance/*`**, **`backend/tests/*`**: CMS backend runtime compliance providers and contract tests.
- **`backend/src/db/pg-migrations/039_mlr_checklist.sql`** (+ **`docs/reference/MLR_Complete_Checklist_484_Items.xlsx`**): Native CMS PostgreSQL checklist tracking feature (`mlr_checklist_items` / `mlr_checklist_profiles`), separate from the Pre-MLR integration mapping.

---

## 5. Content Fixes & Validation Guarantees

- **Factual alignment:** Corrected DB table/column names, Express API routes, and JSON `payload_path` keys across `source/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx` (recorded in its `Corrections applied` sheet), `schema/cms_context.schema.json`, `generated/cms_mapping.json`, `generated/cms_item_mapping.json`, and `docs/cms_technical_mapping.md`. Pre-edit copies live in `archive/pre_content_fix/` with `.bak` suffixes.
- **Automated enforcement:** `mlr_backend/core/cms_mapping.py` recursively checks every nested `payload_path` segment against explicit properties in `schema/cms_context.schema.json`, and `pre_mlr_review/tests/` verifies schema paths, PostgreSQL DDL columns (`backend/src/db/pg-migrations/*.sql`), and mounted Express routes (`backend/src/routes/`).
