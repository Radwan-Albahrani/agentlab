# Docket, the cluster's issue tracker. Built by agentctl with the repo root as context:
# docker build -f apps/docket/Dockerfile .
ARG BUN_VERSION=1.4.5
FROM oven/bun:${BUN_VERSION}-slim AS manifests
WORKDIR /app
COPY packages/ packages/
COPY apps/ apps/
# only the members' package.json: the install below stays cached until one of them or the lockfile changes
RUN find packages apps -type f ! -name package.json -delete && find packages apps -type d -empty -delete

FROM oven/bun:${BUN_VERSION}-slim AS deps
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY --from=manifests /app/ ./
RUN bun install --frozen-lockfile --production --silent --filter @agentlab/docket-service
COPY packages/ packages/
COPY apps/ apps/

FROM oven/bun:${BUN_VERSION}-slim
WORKDIR /app
COPY --from=deps /app/package.json ./
COPY --from=deps /app/node_modules/ node_modules/
COPY --from=deps /app/packages/ packages/
COPY --from=deps /app/apps/docket/src/ apps/docket/src/
COPY --from=deps /app/apps/docket/drizzle/ apps/docket/drizzle/
COPY --from=deps /app/apps/docket/package.json /app/apps/docket/tsconfig.json apps/docket/
# agentctl runs it as its own uid (DOCKET_UID), its data and secrets that uid's
USER 10002:10002
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:8080/healthz'); process.exit(r.ok ? 0 : 1)"]
CMD ["bun", "apps/docket/src/main.ts"]
