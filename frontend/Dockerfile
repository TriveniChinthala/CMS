# syntax=docker/dockerfile:1
#
# Multi-stage build for the CMS frontend (static Vite build, served by nginx).
# No native deps here, so Alpine is fine (unlike the backend image).

FROM node:24-bookworm-slim AS build
RUN corepack enable && corepack prepare pnpm@11.16.0 --activate
WORKDIR /app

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

COPY frontend frontend
COPY lib lib

# BASE_PATH and PORT are required build-time vars (frontend/vite.config.ts
# reads them via loadEnv) — baked in at build, not read at runtime.
ARG BASE_PATH=/
ARG PORT=5173
ENV BASE_PATH=${BASE_PATH}
ENV PORT=${PORT}
RUN pnpm --filter="./frontend" run build

# ---------------------------------------------------------------------------
FROM nginx:1.27-alpine AS runtime

COPY frontend/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/frontend/dist/public /usr/share/nginx/html

# nginx's docker-entrypoint.sh runs envsubst on every file under
# /etc/nginx/templates/*.template into /etc/nginx/conf.d/ automatically —
# BACKEND_HOST/BACKEND_PORT below are picked up at container start, no
# rebuild needed to point at a different backend.
ENV BACKEND_HOST=backend
ENV BACKEND_PORT=3000

EXPOSE 80
