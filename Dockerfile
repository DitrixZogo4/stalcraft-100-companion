# syntax=docker/dockerfile:1.7
# Multi-stage Dockerfile for the STALCRAFT 100% Companion monorepo.
# Targets: `web` (Next.js standalone server) and `worker` (Node.js worker).

FROM node:26.15.0-bookworm-slim AS base
ENV PNPM_HOME="/pnpm" \
    PATH="/pnpm:$PATH" \
    CI=true \
    NEXT_TELEMETRY_DISABLED=1
RUN npm install --global pnpm@12.29.0
WORKDIR /app

# Install workspace dependencies from the frozen lockfile using only manifests,
# so this layer is cached until dependencies change.
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/sources/package.json packages/sources/package.json
COPY packages/map/package.json packages/map/package.json
COPY packages/ui/package.json packages/ui/package.json
RUN pnpm install --frozen-lockfile

# One-shot migration runner for Docker Compose (`migrate` service):
# workspace dependencies + project sources + packages/db/drizzle migrations.
# Runs `pnpm db:migrate` and exits with code 0 on success.
FROM deps AS migrate
COPY . .
CMD ["pnpm", "db:migrate"]

# Build the Next.js web application (output: "standalone" in next.config.ts).
FROM deps AS build-web
COPY . .
RUN pnpm --filter @stalcraft/web build

# Web runtime: minimal Next.js standalone server (no pnpm/dev dependencies).
FROM node:26.15.0-bookworm-slim AS web
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build-web --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=build-web --chown=node:node /app/apps/web/.next/static ./apps/web/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]

# Worker runtime: Node.js 26 runs apps/worker/src/index.ts natively (no build step).
# The worker currently has no runtime dependencies; when pg-boss/workspace deps are
# added in T-108, this stage must copy/install them as well.
FROM node:26.15.0-bookworm-slim AS worker
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node apps/worker/package.json ./apps/worker/package.json
COPY --chown=node:node apps/worker/src ./apps/worker/src
USER node
CMD ["node", "apps/worker/src/index.ts"]
