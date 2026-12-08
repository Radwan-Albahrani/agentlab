# A person's channels service: their chat-app connections. Built with the repo root as context (not rendered or started
# by agentctl yet): docker build -f apps/channels/Dockerfile .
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
RUN bun install --frozen-lockfile --production --silent --filter @agentlab/channels
COPY packages/ packages/
COPY apps/ apps/

FROM oven/bun:${BUN_VERSION}-slim
WORKDIR /app
COPY --from=deps /app/package.json ./
COPY --from=deps /app/node_modules/ node_modules/
COPY --from=deps /app/packages/ packages/
COPY --from=deps /app/apps/channels/src/ apps/channels/src/
COPY --from=deps /app/apps/channels/drizzle/ apps/channels/drizzle/
COPY --from=deps /app/apps/channels/package.json /app/apps/channels/tsconfig.json apps/channels/
USER 10003:10003
EXPOSE 8794 8791
HEALTHCHECK --interval=30s --timeout=5s CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:8794/healthz'); process.exit(r.ok ? 0 : 1)"]
CMD ["bun", "apps/channels/src/main.ts"]
