# PromoVault Solution Templates

Portable JSON snapshots of a tenant's pharma-compliance configuration, suitable
for seeding new tenants or sharing a baseline workflow across deployments.

## What's inside

Both files share the same shape:

```jsonc
{
  "template_version": 1,
  "exported_at": "2026-…",
  "source_tenant_slug": "hetero",
  "include_data": true | false,
  "structure": { "<table>": [{ "_old_id": …, "row": {…} }] },
  "data?":     { "<table>": [{ "_old_id": …, "row": {…} }] }
}
```

### Structure (always included)

`object_types`, `field_definitions`, `roles`, `approval_code_templates`,
`lifecycles`, `stages`, `transitions`, `stage_permissions`.

### Data (only when `include_data=true`)

`countries_in_scope`, `molecules`, `brands`, `therapy_areas`,
`regulatory_authorities`, `pi_documents` (+ `pi_sections`), `claims`
(+ `claim_pi_sections` + `claim_pairings`).

### NEVER included

- `users`, `user_roles`, password hashes — no PII ever leaves the tenant.
- `documents`, `document_versions`, `document_transitions`, `esignatures`,
  `approval_codes`, `re_review_schedule`, `claim_approvals`, `document_claims`
  — these are operational records, not configuration.
- `assets`, `annotations`, files on disk — binary content is tenant-private.
- `system_audit_log`, `tenants` — audit trail and tenant identity are not
  portable.

## Provided templates

| File | Includes data? | Purpose |
| --- | --- | --- |
| `promovault-structural-template.json` | No | Clean baseline — Hetero's lifecycle and roles only. Use to bootstrap a new pharma tenant with the same governance shape but their own reference data. |
| `promovault-hetero-demo-dataset.json` | Yes | Full Hetero demo — structure + countries, brands, molecules, therapy areas, regulatory authorities, PI documents, claims, and pairings. Use to spin up a populated demo environment. |

## How import works

- `POST /api/admin/solution-template/import` — multipart upload, Tenant Admin only.
- Runs inside a single Postgres transaction (`withTransaction` + tenant-scoped DB).
  If any row fails, the whole import rolls back.
- Each row is de-duplicated against the target tenant by a natural key
  (`roles.slug`, `brands.name`, `countries_in_scope.country_code`, etc.). A
  pre-existing row is **reused** (its `id` is mapped) rather than duplicated.
- Foreign keys are remapped from source-tenant ids to target-tenant ids using
  the per-table id maps built during the import. Rows whose FK target is
  missing (e.g. you imported claims without their brands) are reported as
  **skipped** rather than failing the whole import.

Response shape:

```jsonc
{
  "inserted": { "brands": 10 },
  "reused":   { "roles":  2 },
  "skipped":  { "claims": 0 },
  "total":    127
}
```

## How export works

- `GET /api/admin/solution-template/export?include_data=true|false` — Tenant
  Admin only.
- Streams a download with
  `Content-Disposition: attachment; filename="<slug>-solution-template-<suffix>.json"`.
- Rows are emitted in dependency order so the same file can be imported into a
  fresh tenant without intermediate steps.

## Relation to DB seed

| Goal | Mechanism |
| --- | --- |
| Empty Postgres + platform demo users | Boot seed (`src/db/seed.ts`) |
| Wockhardt demo dataset | `seed/wockhardt.ts` (boot / `WOCKHARDT_RESEED`) |
| Clone config into another *tenant* | Solution template import (this folder) |
