# syntax=docker/dockerfile:1.7
# Multi-stage Dockerfile for the STALCRAFT 100% Companion monorepo.
# Targets: `web` (Next.js standalone server) and `worker` (Node.js worker).

FROM node:26.15.0-bookworm-slim AS base
ENV PNPM_HOME="/pnpm" \
    PATH="/pnpm:$PATH" \
    CI=true \
    HUSKY=0 \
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

# Worker production dependencies: @stalcraft/worker and its workspace dependencies
# (@stalcraft/core, @stalcraft/db, @stalcraft/shared, @stalcraft/sources).
FROM base AS worker-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/worker/package.json apps/worker/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/sources/package.json packages/sources/package.json
RUN pnpm install --frozen-lockfile --prod --filter @stalcraft/worker...

# Worker runtime: Node.js 26 runs TypeScript natively (no build step).
# Sources of the worker and its workspace dependencies are added on top of the
# production dependency tree; the process runs as the unprivileged `node` user.
FROM node:26.15.0-bookworm-slim AS worker
ENV NODE_ENV=production
WORKDIR /app
COPY --from=worker-deps --chown=node:node /app ./
COPY --chown=node:node apps/worker/src ./apps/worker/src
COPY --chown=node:node packages/db/src ./packages/db/src
COPY --chown=node:node packages/core/src ./packages/core/src
COPY --chown=node:node packages/shared/src ./packages/shared/src
COPY --chown=node:node packages/sources/src ./packages/sources/src
USER node
CMD ["node", "apps/worker/src/index.ts"]
