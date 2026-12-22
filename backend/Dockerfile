# syntax=docker/dockerfile:1
#
# Multi-stage build for the CMS backend (Express + PostgreSQL API).
#
# Debian-slim (not Alpine): LibreOffice and the native modules this app
# depends on (sharp, @napi-rs/canvas) ship prebuilt glibc binaries first —
# musl (Alpine) support is spotty and has already caused production
# breakage once in this project's history. Debian-slim avoids that class
# of bug entirely.

FROM node:24-bookworm-slim AS base
RUN corepack enable && corepack prepare pnpm@11.16.0 --activate
WORKDIR /app

# ---------------------------------------------------------------------------
# deps+build: install the full workspace (needed for pnpm's single lockfile
# and backend's workspace:* deps), then build just the backend.
# ---------------------------------------------------------------------------
FROM base AS build

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY backend/package.json backend/package.json
COPY frontend/package.json frontend/package.json
COPY scripts/package.json scripts/package.json
COPY lib/api-client-react/package.json lib/api-client-react/package.json
COPY lib/api-spec/package.json lib/api-spec/package.json
COPY lib/api-zod/package.json lib/api-zod/package.json
COPY lib/db/package.json lib/db/package.json
COPY lib/shared/package.json lib/shared/package.json
COPY lib/templates/package.json lib/templates/package.json
RUN pnpm install --frozen-lockfile

COPY backend backend
COPY lib lib
RUN pnpm --filter="./backend" run build

# `build` (this stage, unmodified beyond this point) still has the full
# workspace install with devDependencies — used as-is by the docker-compose
# `backend-test` service to run the test suite.

# ---------------------------------------------------------------------------
# deploy: separate stage, NOT reused for tests — `pnpm deploy --prod` mutates
# pnpm's recorded install state for the whole workspace it runs in (a later
# `pnpm --filter=./backend test` in that same state silently reinstalls
# node_modules as production-only first, wiping tsx and every other
# devDependency the test run needs). Isolating it here keeps `build` pristine.
# ---------------------------------------------------------------------------
FROM build AS deploy

# Self-contained, non-symlinked deploy dir: resolves backend's workspace:*
# deps and installs only production dependencies as real files, which is
# what actually needs to exist in node_modules at runtime (everything else
# is bundled into dist/index.mjs by esbuild — see backend/build.mjs's
# `external` list for exactly what stays unbundled).
RUN pnpm --filter="./backend" deploy --prod --legacy /deploy/backend

# ---------------------------------------------------------------------------
# runtime: LibreOffice + font/X11 stack for Office-document (PPTX/DOCX)
# preview conversion (see DEPENDENCIES.md), plus the deployed backend.
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    libreoffice \
    fontconfig fonts-dejavu-core \
    libfreetype6 libcairo2 libpango-1.0-0 libpangocairo-1.0-0 \
    libglib2.0-0 libexpat1 libnss3 libnspr4 libdbus-1-3 libcups2 \
    libx11-6 libxtst6 libxrender1 libxrandr2 libxfixes3 libxext6 \
    libxdamage1 libxcomposite1 libxcb1 libgl1 libdrm2 libxkbcommon0 \
    libatspi2.0-0 libatk1.0-0 libasound2 \
    && rm -rf /var/lib/apt/lists/*

# WORKDIR must be /app/backend, not /app: esbuild-plugin-pino bakes the
# worker scripts' ABSOLUTE build-time path (/app/backend/dist/...) into the
# bundle rather than resolving it relative to __dirname at runtime — build.mjs
# runs with cwd=backend/, so that's the literal path pino's worker_threads
# setup looks for. Flattening this to /app/dist breaks pino-worker.mjs's
# thread-stream-worker.mjs lookup at boot (MODULE_NOT_FOUND).
WORKDIR /app/backend
COPY --from=deploy /deploy/backend .
COPY --from=deploy /app/backend/dist ./dist
COPY --from=deploy /app/backend/pg-migrations ./pg-migrations
COPY --from=deploy /app/backend/assets ./assets

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "--enable-source-maps", "dist/index.mjs"]
