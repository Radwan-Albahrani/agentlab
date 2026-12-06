# hub web app

The hub's React app (`web/`: React, StyleX, Base UI on [Liquid Glass UI](https://github.com/Radwan-Albahrani/liquid-glass-ui),
built with Bun and Vite). The backend that serves it is [`apps/hub`](../apps/hub/README.md); its image
(`apps/hub/Dockerfile`) builds this app and serves it.

## Develop and test

Everything runs in pinned containers; only Docker is needed.

```
hub/test.sh check            web types, lint, format, unit tests (vitest), production build (FIX=1 autofixes)
hub/test.sh build [tag]      build agentlab/hub:<tag> and agentlab/docket:<tag> (default: test-<this checkout>, which
                             `instance` runs: worktrees side by side never run on each other's builds)
hub/test.sh clean [tag]      remove the images `build` made (default: this checkout's)
hub/test.sh instance start   a throwaway hub on 127.0.0.1:7189 over example data (apps/hub/test/instance.ts), with fake
                             agents and host, and a real Docket of its own on 7239 (apps/docket/test/instance.ts,
                             seeded; POST /test/reset puts the seed back)
hub/test.sh e2e [url] [spec] Playwright click-through, a worker per hub (url: comma-separated; SHOTS=<dir> saves
                             screenshots; extra args go to playwright)
hub/test.sh browser          build, start 6 throwaway hubs (HUBS=<n>) in a free slot, e2e, stop them and remove its
                             images: runs side by side with other checks, each with its own image, ports and data
hub/test.sh all              check, then browser
```

The browser suite runs `app.spec.ts`, `perf.spec.ts` and `docket.spec.ts`, the last against each hub's own Docket:
the page is the admin's, and a context with `X-Agentlab-User: sara@example.com` is sara's.

The web app's tooling is native: `bun check` type-checks (TypeScript 7 semantics, every core), `oxlint --type-aware`
lints (`.oxlintrc.json`: the typescript-eslint strict and stylistic type-checked rules, React and the React Compiler
rules, jsx-a11y, StyleX through its plugin; type information from TypeScript 7 via `oxlint-tsgolint`), and `bun fmt`
formats (`bunfig.toml`). `bun run verify` runs all three. The npm scripts avoid the names `check` and `fmt`: a script
named like a Bun command would shadow Bun's own.

For the web app alone: `hub/test.sh instance start`, then `cd web && bun install && bun run dev` (it proxies `/api` to
the throwaway hub, or to `HUB_URL`).
