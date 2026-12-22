# Sciagen CMS (PromoVault)

Pharma promotional-content compliance platform: multi-tenant document lifecycle,
approvals, claims, assets/annotations, and admin reference data.

| Layer | Package | Stack |
| --- | --- | --- |
| API | `backend` (`@workspace/api-server`) | Express 5, PostgreSQL (`pg`), Zod env config |
| UI | `frontend` (`@workspace/web`) | React 19, Vite 7, TanStack Query |
| Shared | `lib/*` | Zod schemas, API client, templates |

> **Runtime database is PostgreSQL only.** SQLite is no longer used at runtime.
> A one-time SQLite → Postgres data copy tool remains for migrating old local DBs.

---

## Prerequisites

| Tool | Version | Notes |
| --- | --- | --- |
| Node.js | 24.x | Tested on 24.x |
| pnpm | 10.x | Required — npm/yarn are blocked |
| PostgreSQL | 14+ | Local or hosted |

Optional (Office preview conversion): LibreOffice (`soffice` on `PATH`).

---

## Repository layout

```
CMS/
├── backend/                 # Express API (@workspace/api-server)
│   ├── src/
│   │   ├── config/env.ts    # Zod-validated env (loads .env)
│   │   ├── db/pg/           # Pool, tenantDb wrapper, migrations runner
│   │   ├── db/pg-migrations/# PG SQL migrations (source of truth)
│   │   ├── db/seed.ts       # First-boot + Wockhardt demo seed
│   │   ├── routes/          # HTTP routes
│   │   └── seed/wockhardt.ts
│   ├── scripts/
│   ├── uploads/             # Local file storage (avatars, assets, branding)
│   ├── .env.example
│   └── package.json
├── frontend/                # Vite React app (@workspace/web)
│   ├── .env.example
│   └── package.json
├── lib/                     # Shared workspace packages
├── DEPENDENCIES.md          # Dependency inventory + env table
└── README.md                # This file
```

---

## Quick start (local)

### 1. Install dependencies

From the **repo root**:

```powershell
pnpm install
```

### 2. Create a Postgres database

```sql
CREATE DATABASE sciagencms_copy;
```

Use a **fresh** database (or one already migrated with this app’s PG ledger).
Do not point `DATABASE_URL` at an old SQLite-style migration ledger.

### 3. Configure backend

```powershell
cd backend
copy .env.example .env
```

Edit `backend/.env` at minimum:

```env
DATABASE_URL=postgres://USER:PASSWORD@localhost:5432/sciagencms_copy
PORT=3000
SESSION_SECRET=change-me-to-a-long-random-string
NODE_ENV=development
```

See [`backend/.env.example`](backend/.env.example) and [`DEPENDENCIES.md`](DEPENDENCIES.md) for the full variable list.

### 4. Configure frontend

```powershell
cd frontend
copy .env.example .env
```

Default local values:

```env
PORT=5173
BASE_PATH=/
VITE_API_TARGET=http://127.0.0.1:3000
```

### 5. Start the backend

```powershell
cd backend
pnpm run build
pnpm start
```

On boot the server will:

1. Apply any pending Postgres migrations (`backend/pg-migrations` after build)
2. Run idempotent seed / demo data helpers
3. Listen on `PORT` (default **3000**)

Log line to expect: `Server listening` with `port: 3000`.

> **Windows note:** `pnpm run dev` in backend uses a Unix `export` and is awkward
> in PowerShell. Prefer `pnpm run build` then `pnpm start`.

### 6. Start the frontend

In a **second** terminal:

```powershell
cd frontend
pnpm run dev
```

Open **http://localhost:5173**. Vite proxies `/api` to `VITE_API_TARGET`.

### 7. Sign in (demo accounts)

| Email | Password | Notes |
| --- | --- | --- |
| `admin@sciagen.ai` | `demo123` | Sciagen / Hetero-style demo tenant (common local login) |
| `admin@hetero.com` | `demo123` | Created on first-boot seed |
| `admin@wockhardt.com` | `demo1234` | Wockhardt demo tenant (if seed applied) |
| `superadmin@sciagen.ai` | `Admin@123` | Platform super-admin (first boot) |

---

## How database migrations work

Migrations live in:

- **Source:** `backend/src/db/pg-migrations/*.sql`
- **Runtime copy (after build):** `backend/pg-migrations/*.sql`

Current baseline files:

| File | Purpose |
| --- | --- |
| `001_baseline.sql` | Full Postgres schema (tables, indexes, FKs) |
| `002_immutability_triggers.sql` | Append-only audit / immutability triggers |

### When they run

`pnpm start` → `runMigrations()` in `backend/src/db/pg/index.ts`:

1. Ensures a `migrations` ledger table exists
2. Lists `*.sql` files sorted by name
3. Runs each file **not yet recorded** in `migrations`, inside a transaction
4. Inserts the filename into `migrations` on success

No separate `migrate` CLI is required for normal development — **start the API**.

### Adding a new migration

1. Add `backend/src/db/pg-migrations/003_your_change.sql` (next number, zero-padded)
2. Rebuild (`pnpm run build`) so it is copied to `backend/pg-migrations/`
3. Restart the server — it applies only the new file

### Important

- The PG `migrations` table is **independent** of any old SQLite migration history.
- Point `DATABASE_URL` at a DB that was created with this PG baseline, or is empty so boot can apply `001` + `002`.

---

## Seeding a fresh database

Use when you want demo tenants/users on a new Postgres database.

1. Point `DATABASE_URL` at an empty (or new) database
2. Start the backend (`pnpm run build` + `pnpm start`)
3. Boot applies migrations, then `runSeed()`:
   - First boot: super-admin + Hetero tenant + admin user
   - Every boot: idempotent helpers + `seedWockhardt` (skips if data already present)

Force a destructive Wockhardt re-seed (wipes/rebuilds that demo dataset):

```env
WOCKHARDT_RESEED=1
```

Then restart the backend. Set back to `0` after.

---

## Common commands

| Where | Command | Purpose |
| --- | --- | --- |
| Root | `pnpm install` | Install workspace |
| Root | `pnpm run typecheck` | Typecheck packages |
| Backend | `pnpm run build` | Bundle API → `dist/` + copy PG migrations |
| Backend | `pnpm start` | Run API (migrations + seed + listen) |
| Backend | `pnpm test` | Node test suite (needs PG `DATABASE_URL`) |
| Frontend | `pnpm run dev` | Vite dev server |
| Frontend | `pnpm run build` | Production UI build |

---

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `DATABASE_URL is required` / Zod env error | Missing `backend/.env` | Copy `.env.example` → `.env` |
| `PORT environment variable is required` (Vite) | Missing `frontend/.env` | Copy `.env.example` → `.env` |
| `EADDRINUSE :::3000` | Old API still running | Kill the process on port 3000, then `pnpm start` |
| Migration / column errors on boot | Wrong DB (old schema) | Use a fresh DB or the DB created with PG `001`/`002` |
| Avatar / asset 404 | Upload path mismatch | Ensure files are under `backend/uploads/` |
| `INSERT OR IGNORE` / unparseable SQL | Stale SQLite SQL against PG parser | Use current `backend` code (PG uses `ON CONFLICT`) |

---

## Further reading

- [`backend/README.md`](backend/README.md) — API details, migrations, seed, data copy
- [`frontend/README.md`](frontend/README.md) — UI env and Vite proxy
- [`DEPENDENCIES.md`](DEPENDENCIES.md) — full dependency + env inventory
- [`backend/tools/legacy/README.md`](backend/tools/legacy/README.md) — archived SQLite seeds
- [`backend/templates/README.md`](backend/templates/README.md) — solution template import/export
