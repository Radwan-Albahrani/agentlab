# The gate (Traefik's forwardAuth). Built by agentctl with the repo root as context: docker build -f apps/gate/Dockerfile .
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
RUN bun install --frozen-lockfile --production --silent --filter @agentlab/gate
COPY packages/ packages/
COPY apps/ apps/

FROM oven/bun:${BUN_VERSION}-slim
# its secrets on the host are this uid's and group's (agentctl's GATE_UID)
RUN groupadd --system --gid 10001 gate && useradd --system --no-create-home --uid 10001 --gid 10001 gate
WORKDIR /app
COPY --from=deps /app/package.json ./
COPY --from=deps /app/node_modules/ node_modules/
COPY --from=deps /app/packages/ packages/
COPY --from=deps /app/apps/gate/ apps/gate/
USER gate
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:8080/health'); process.exit(r.ok ? 0 : 1)"]
CMD ["bun", "apps/gate/src/main.ts"]
