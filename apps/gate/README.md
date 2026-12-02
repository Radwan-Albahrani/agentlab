# gate (TypeScript)

The TypeScript port of `gate/` (Python: `gate/gate/*.py`, tests in `gate/tests/`): Traefik forwardAuth `/verify`
(pass 1), the OIDC relying party for private HTTPS, the `/_agentlab/` picker (pass 2). Fastify, no queue. What it
decides is unchanged; see `gate/README.md` until the cutover moves that text here.

Uses: `@agentlab/cluster` (cluster.json, last good copy kept), `@agentlab/scope` (signs `X-Agentlab-Proof`; Fernet for
the cookies), `@agentlab/contracts` (`accounts.onboarding`, asked of `http://agent-<id>:8790` with a 2 s timeout),
`@agentlab/log`. JWTs are checked with `jose` (RS256 only), the HTTPS sign-in is an XState machine (`src/flow.ts`).

| File                                           | What                                                                                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`                                  | environment (`GATE_CONFIG`, `GATE_PORT`, `GATE_SECRETS`, `GATE_ALLOW_NONE`), refuses mode `none` without `GATE_ALLOW_NONE=1` (exit 2) |
| `src/app.ts`                                   | the Fastify routes: `/health`, `/verify` (any method), pages (GET/HEAD, else 405)                                                     |
| `src/config.ts`, `src/cluster.ts`              | hosts, sites, who may open what; cluster.json re-read on change                                                                       |
| `src/tokens.ts`, `src/jwt.ts`                  | Cloudflare Access tokens; signing keys cached, refetched for an unknown kid at most every 30 s                                        |
| `src/oidc.ts`, `src/flow.ts`, `src/secrets.ts` | the HTTPS sign-in (code flow + PKCE, state, nonce), its cookies and the secrets folder                                                |
| `src/onboarding.ts`                            | onboarding state: done kept, not done for 10 s, unreachable counts as done                                                            |
| `src/landing.ts`                               | the picker, denied and sign-in-failed pages                                                                                           |

## Upgrading from the Python gate

Nothing on disk changes, so there is no migration step: `GATE_SECRETS` keeps `session.key`, `oidc-client-id`,
`oidc-client-secret` and `https-live` as agentctl writes them, and `__Host-agentlab_session` / `__Host-agentlab_oidc`
stay Fernet tokens under the same derived keys (`agentlab session v1`, `agentlab pending v1`) with the same JSON. A
browser signed in by the Python gate stays signed in, and a sign-in it started finishes here. `src/python.test.ts`
checks this against cookies the Python gate minted (`test/fixtures/python/`, made by `gate/gate/oidc.py` at a fixed
time and IV); `packages/scope/src/fernet.test.ts` checks the Fernet bytes.

## Ported tests

| Python                                                                  | TypeScript                                                                    | Notes                                                                            |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `gate/tests/test_gate.py` `Cloudflare`                                  | `src/gate.test.ts` `cloudflare-access`                                        | plus: an `iat` in the future, no cluster.json at all, a body type without a body |
| `Site`, `Tailscale`, `Tinyauth`, `Proof`, `Onboard`, `Several`, `Pages` | `src/gate.test.ts`, same names                                                | plus: HEAD, a real listening server                                              |
| `ModeNone`                                                              | `src/gate.test.ts` `mode none`                                                | `main()` returning 2 is `fromEnv()` returning 2                                  |
| `ExampleCluster`                                                        | `src/gate.test.ts` `agentctl's cluster.json`                                  |                                                                                  |
| `gate/tests/test_oidc.py` `Oidc`                                        | `src/oidc.test.ts`                                                            | plus: several audiences with `azp`, client secret by POST                        |
| (new)                                                                   | `src/python.test.ts`, `src/flow.test.ts`, `packages/scope/src/fernet.test.ts` | Python cookies, the sign-in machine, Fernet vectors                              |
| (new)                                                                   | `apps/parity/cases/gate.test.ts`                                              | both builds side by side: every mode, pages, the sign-in, cookies across them    |

```
bun test apps/gate
```
