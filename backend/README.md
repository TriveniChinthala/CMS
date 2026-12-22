# Backend — `@workspace/api-server`

Express API for Sciagen CMS / PromoVault. **PostgreSQL only** at runtime.

## Start (step by step)

### 1. Prerequisites

- Node 24 + pnpm 10 (from repo root: `pnpm install`)
- PostgreSQL running locally or remotely
- A database created for this app (example name: `sciagencms_copy`)

### 2. Environment

```powershell
cd backend
copy .env.example .env
```

Required keys in `.env`:

```env
DATABASE_URL=postgres://USER:PASSWORD@localhost:5432/sciagencms_copy
PORT=3000
SESSION_SECRET=change-me-to-a-long-random-string
NODE_ENV=development
```

Optional pool / SSL / seed vars are documented in [`.env.example`](.env.example).
Config is loaded and validated by [`src/config/env.ts`](src/config/env.ts) (fail-fast Zod schema).

**Super Admin email fallback (File-drop tenants):** see [`docs/super-admin-email-config.md`](../docs/super-admin-email-config.md).

### 3. Build

```powershell
pnpm run build
```

This:

- Bundles the API to `dist/index.mjs`
- Copies `src/db/pg-migrations/*.sql` → `pg-migrations/` (what the running server reads)

### 4. Run

```powershell
pnpm start
```

Boot sequence ([`src/index.ts`](src/index.ts)):

1. `runMigrations()` — apply pending SQL from `pg-migrations/`
2. `runSeed()` — first-boot + idempotent demo helpers / Wockhardt seed
3. Backfills (SLA defaults, divisions, fingerprints, expiry, audit chains, …)
4. Listen on `PORT`

Expect: `Server listening` / `port: 3000`.

**Windows:** avoid `pnpm run dev` (uses Unix `export`). Use `build` + `start`.

API base URL for local UI: `http://127.0.0.1:3000`  
Health-style check: sign in via `POST /api/auth/login` or open the frontend.

---

## Database migrations

| Location | Role |
| --- | --- |
| `src/db/pg-migrations/` | Source of truth (edit / add files here) |
| `pg-migrations/` | Runtime copy produced by `pnpm run build` |
| Table `migrations` | Ledger of applied filenames |

### Current files

- `001_baseline.sql` — full schema
- `002_immutability_triggers.sql` — immutability / audit triggers

### Behaviour

Implemented in [`src/db/pg/index.ts`](src/db/pg/index.ts) → `runMigrations()`:

- Creates `migrations` if missing
- Sorts `*.sql` by filename
- Runs each unapplied file in a transaction, then records it
- Skips already-applied files (`No new migrations to run`)

There is **no** separate migrate CLI for day-to-day work — starting the server migrates.

### Adding a migration

1. Create `src/db/pg-migrations/003_short_name.sql`
2. `pnpm run build`
3. `pnpm start`

### Do not

- Point `DATABASE_URL` at a database whose `migrations` ledger came from old SQLite tooling
- Manually insert SQLite migration rows into the PG `migrations` table

---

## Seeding

### Built-in seed (Postgres)

Entry: [`src/db/seed.ts`](src/db/seed.ts), called on every boot.

| Situation | What happens |
| --- | --- |
| Empty DB (no `super_admins`) | Creates `superadmin@sciagen.ai` / `Admin@123`, Hetero tenant, `admin@hetero.com` / `demo123` |
| Already seeded | Skips primary seed; still runs idempotent helpers + `seedWockhardt` |
| Wockhardt demo already present | Skips unless `WOCKHARDT_RESEED=1` |

Wockhardt demo password for seeded users: **`demo1234`** (e.g. `admin@wockhardt.com`).

Common local login after migrated/demo data: **`admin@sciagen.ai` / `demo123`**.

### Force Wockhardt re-seed

In `.env`:

```env
WOCKHARDT_RESEED=1
```

Restart once, then set back to `0`.

### Legacy SQLite seed scripts

Archived under [`tools/legacy/`](tools/legacy/) — **not** on the boot path. See that folder’s README.

---

## Tests

```powershell
# DATABASE_URL must be set (tests use loadTestEnv → .env)
pnpm test
```

Core PG suite expects a reachable Postgres URL. Prefer `--test-concurrency=1` (already in the script) for isolation.

---

## Uploads layout

Canonical root: `backend/uploads/`

| Path | Content |
| --- | --- |
| `uploads/user-avatars/` | Profile avatars |
| `uploads/tenant-branding/` | Tenant logos |
| `uploads/<tenantId>/<documentId>/` | Document assets |

Resolved via [`src/lib/appPaths.ts`](src/lib/appPaths.ts) so both `tsx` and the flat `dist/` bundle agree on `backend/` as the package root.

---

## Useful scripts

| Script | Purpose |
| --- | --- |
| `pnpm run build` | Bundle + copy migrations |
| `pnpm start` | Run server |
| `pnpm test` | Backend tests |
| `pnpm run typecheck` | `tsc --noEmit` |
