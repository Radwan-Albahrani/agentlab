# Contributing to agentlab

Thanks for helping. agentlab runs on people's own machines with their code and logins on it, so changes are held to a
simple bar: small, tested, and easy to read.

## Before you start

- **Bugs:** open an issue with what you ran, what you expected, and the output of `agentctl doctor --json` (remove
  anything private first).
- **Features:** open an issue first so we can agree on the shape before you write code. Anything that crosses parts
  (the apps in `apps/`, the packages in `packages/`, the agent image, the host's units) starts as a change to [docs/architecture.md](docs/architecture.md).
- **Security problems:** never in a public issue. See [SECURITY.md](SECURITY.md).

## Making a change

1. Fork, then branch from `main` (`fix/gate-host-case`, `feat/hub-device-names`).
2. Keep the change focused; one pull request, one purpose.
3. Run the checks. They need only Docker:
   ```sh
   scripts/check.sh                   # everything: types, tests, shell, hub, browser
   TESTS=apps/gate scripts/check.sh tests   # just the tests of what you touched
   FIX=1 scripts/check.sh types       # format first, then check types, lint and boundaries
   ```
   A change to an upgrade path (agentctl update or apply, cli/agentctl, the host's install steps, an app's first-start
   migration) also gets the upgrade simulation: `scripts/upgrade-sim.sh` boots a throwaway Ubuntu 24.04 VM (QEMU on
   KVM, in a container that only gets `/dev/kvm`), installs the last Python release (9ea0337) with a test cluster and
   fake people's data (`scripts/upgrade-sim/seed-*.sh`), runs `agentctl update --resume` to your HEAD, and checks
   that every container is healthy with clean logs, the host's units moved over, and nothing was lost or re-moded
   (`checks.sh`, `verify-*.sh`); it runs the update twice to prove the second is a no-op. About an hour; the report is
   in `upgrade-sim-out/report.txt`. `--via host-agent` runs the update from inside the host agent's unit, `--here`
   runs it on a disposable machine with no VM (CI does this nightly: `.github/workflows/upgrade-sim.yml`), and
   `--save-seeded` / `--use-seeded` keep the seeded disk so the next run starts at the update.
4. Add or update tests for what you changed. Security-relevant code (gate, hub access, firewall, anything that reads
   files agents control) needs a test for the attack it prevents, not just the happy path.
5. Open a pull request against `main` and fill in the template. CI must pass; a maintainer reviews and merges.

`main` is protected: nobody pushes to it directly, history is never rewritten, and every change lands through a
reviewed pull request with green checks.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/), checked on every pull request:

```
feat(hub): show each paired device's last use
fix(gate): refuse mixed-case hosts that aren't ours
docs(readme): explain the Tailscale-only setup
chore(deps): bump traefik to v3.3.5
```

Types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `perf`, `build`. Scopes are the app, package or
folder names (`agentctl`, `host`, `gate`, `hub`, `docket`, `accounts`, `companion`, `image`, `queue`, `skills`) or
`deps`, `readme`. Pull requests are squash-merged, so the
pull request title is the commit message: write it in the same format.

## Dependencies

Each agentlab host moves the workspace's packages, Bun and Valkey itself: a daily job takes versions at least 7 days
old, runs the checks on them and keeps only what passes (`apps/host/src/deps`). Dependabot opens grouped weekly updates
for Actions, the hub web app's bun packages and the Docker base images. Its
automatic *security* fix pull requests for the hub fail: they run as npm and can't rewrite `bun.lock`. When an alert
names a hub package, bump it in `hub/web/package.json`, run `bun install` in the hub's pinned Bun image (see
`hub/test.sh`) to update `bun.lock`, and check with `hub/test.sh all`; or wait for the weekly bun update.

## Code style

- Clean, readable, not over-engineered. Comments say *why*, not what; module headers say why the mechanism exists.
- TypeScript on Bun, one workspace (`apps/`, `packages/`): Fastify and Zod for every API (its contract in
  `packages/contracts`), Drizzle on `bun:sqlite`, XState for real state machines, BullMQ through `@agentlab/queue` for
  every job. `bun run verify` (`bun check` types, `oxlint --type-aware` lint with warnings denied, `bun fmt` format,
  `scripts/boundaries.ts` for who may import whom) must pass; tests are `bun test`.
- Shell: `set -eu`, passes `shellcheck`.
- Hub web: TypeScript, React, StyleX, Base UI; `bun`. `bun run verify` in `hub/web` must pass, as must
  `hub/test.sh check` (vitest and the production build).
- LF line endings everywhere (`.gitattributes` enforces it).
- Nothing personal in the repo: no real names, emails, domains, IPs, tokens or company details. Tests and examples use
  `example.com`.

## Licence

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
