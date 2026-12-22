# Legacy SQLite seed scripts

Moved off the live boot path during the SQLite → PostgreSQL migration.

| File | Former role |
| --- | --- |
| `hetero.ts` | Hetero demo seed (opened better-sqlite3 directly) |
| `video-annotations.ts` | Video annotation seed |

## What the app uses instead

| Path | Role |
| --- | --- |
| `backend/src/db/seed.ts` | Boot seed on Postgres (super-admin, Hetero tenant, helpers) |
| `backend/src/seed/wockhardt.ts` | Wockhardt demo dataset (Postgres, called from `runSeed`) |

These legacy files are **reference only**. They are not wired into `package.json`
scripts and must not be run against production Postgres as-is.

## If you need old SQLite *data* in Postgres

Do **not** re-run these seeds. Use the one-time row copy:

```powershell
cd backend
pnpm run migrate:data
```

See the root [`README.md`](../../../README.md) and [`backend/README.md`](../../README.md)
sections on migrations and SQLite → PG data copy.
