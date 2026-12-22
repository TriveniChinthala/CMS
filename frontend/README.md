# Frontend — `@workspace/web`

React + Vite UI for Sciagen CMS / PromoVault. Talks to the Express API via a
dev-server proxy (`/api` → backend).

## Start (step by step)

### 1. Install (once, from repo root)

```powershell
cd ..   # if you are inside frontend/
pnpm install
```

### 2. Environment

```powershell
cd frontend
copy .env.example .env
```

Required local values ([`.env.example`](.env.example)):

```env
PORT=5173
BASE_PATH=/
VITE_API_TARGET=http://127.0.0.1:3000
```

| Variable | Purpose |
| --- | --- |
| `PORT` | Vite listen port (**required** — read in `vite.config.ts` via `loadEnv`) |
| `BASE_PATH` | Public base path (`/` locally) |
| `VITE_API_TARGET` | Backend origin for the `/api` proxy |

`.env` is gitignored. Never commit secrets here (there should be none for local UI).

### 3. Start the backend first

The UI expects the API on `VITE_API_TARGET` (default `http://127.0.0.1:3000`).

```powershell
cd ..\backend
pnpm run build
pnpm start
```

See [`../backend/README.md`](../backend/README.md).

### 4. Start the frontend

```powershell
cd frontend
pnpm run dev
```

Open **http://localhost:5173**.

`vite.config.ts` loads `.env` with Vite’s `loadEnv` before reading `PORT` /
`BASE_PATH` / `VITE_API_TARGET`, so shell exports are optional for local use.

---

## Scripts

| Command | Purpose |
| --- | --- |
| `pnpm run dev` | Dev server (`--host 0.0.0.0`) |
| `pnpm run build` | Production build |
| `pnpm run serve` | Preview production build |
| `pnpm run typecheck` | TypeScript check |

---

## Proxy

In development, requests to `/api/*` are proxied to `VITE_API_TARGET`.
Cookies / session auth go to the backend; keep both apps on localhost so the
session cookie works.

---

## Common issues

| Symptom | Fix |
| --- | --- |
| `PORT environment variable is required` | Create `frontend/.env` from `.env.example` |
| API 401 / network errors | Start backend on port 3000; check `VITE_API_TARGET` |
| Blank “Not found” on document detail | Usually a backend 500 — check API logs |
| Avatar 404 | Backend uploads path; see backend README |

---

## Demo login

Use accounts from the root [`README.md`](../README.md) (e.g. `admin@sciagen.ai` / `demo123` when that tenant exists in your DB).
