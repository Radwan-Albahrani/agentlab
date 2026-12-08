# The hub: the web app (apps/web) built here and served by the hub's backend. Built by agentctl with the repo root as
# context: docker build -f apps/hub/Dockerfile .
ARG BUN_VERSION=1.4.5
FROM oven/bun:${BUN_VERSION}-slim AS manifests
WORKDIR /app
COPY packages/ packages/
COPY apps/ apps/
# only the members' package.json: the installs below stay cached until one of them or the lockfile changes
RUN find packages apps -type f ! -name package.json -delete && find packages apps -type d -empty -delete

FROM oven/bun:${BUN_VERSION}-slim AS web
WORKDIR /repo
COPY package.json bun.lock bunfig.toml ./
COPY --from=manifests /app/ ./
RUN bun install --frozen-lockfile --silent --filter @agentlab/web
# the rules the web app shares with the backends (@agentlab/core's *-rules and chat-apps, no other imports), and its
# design system
COPY packages/core/ packages/core/
COPY packages/ui/ packages/ui/
COPY apps/web/ apps/web/
WORKDIR /repo/apps/web
# only the bundle: types, lint, format and tests already passed in the checks
RUN bun --bun vite build --logLevel warn
# each script, style and icon gzipped once here: the hub sends the .gz as it is
RUN find dist -type f \( -name '*.js' -o -name '*.css' -o -name '*.svg' -o -name '*.json' \) -size +1k \
      -exec gzip -9 -k {} +

FROM oven/bun:${BUN_VERSION}-slim AS deps
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY --from=manifests /app/ ./
RUN bun install --frozen-lockfile --production --silent --filter @agentlab/hub
COPY packages/ packages/
COPY apps/ apps/

FROM oven/bun:${BUN_VERSION}-slim
WORKDIR /app
COPY --from=deps /app/package.json ./
COPY --from=deps /app/node_modules/ node_modules/
COPY --from=deps /app/packages/ packages/
COPY --from=deps /app/apps/hub/src/ apps/hub/src/
COPY --from=deps /app/apps/hub/package.json /app/apps/hub/tsconfig.json apps/hub/
COPY --from=web /repo/apps/web/dist/ apps/hub/static/
EXPOSE 8080 8081
HEALTHCHECK --interval=30s --timeout=5s CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:8080/health'); process.exit(r.ok ? 0 : 1)"]
CMD ["bun", "apps/hub/src/main.ts"]
