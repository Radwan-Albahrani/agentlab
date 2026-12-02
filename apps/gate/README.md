# gate (TypeScript, being ported)

The TypeScript port of `gate/` (Python: `gate/gate/*.py`, tests in `gate/tests/`): Traefik forwardAuth `/verify`, the
OIDC relying party, the `/_agentlab/` picker. Fastify, no queue.

Uses: `@agentlab/cluster`, `@agentlab/scope` (signs proofs), `@agentlab/contracts` (asks agents for onboarding through
`accounts.ts`), `@agentlab/log`. Keeps the Fernet session and flow cookies, so nobody signs in again.
