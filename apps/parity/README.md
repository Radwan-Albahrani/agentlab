# parity (checks only, removed at cutover)

Runs the same HTTP requests and CLI commands against the Python and the TypeScript build of a part while both exist,
and fails on any difference nobody meant to make: gate `/verify` decisions per access mode, hub scope (who gets 403),
Accounts and bridge routes against a fake T3, agentctl `--json` results and rendered files. No Python source of its
own; deleted with the Python in the cutover commit. Docket has no Python twin, so it has no cases here.

## Layout

| Path                      | Holds                                                                                                 | Owner            |
| ------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------- |
| `src/`                    | the harness (below) and its own tests                                                                 | parity           |
| `cases/<key>.test.ts`     | one part's cases: `gate`, `hub`, `accounts`, `agentctl`                                               | that part's port |
| `expected-diffs/<key>.ts` | the differences that part means to make, each with its reason (`export default expectedDiffs([...])`) | that part's port |
| `check.sh`                | runs everything in one container with both builds                                                     | parity           |

A part's port agent writes only its own two files, so ports never edit the same file. `src/layout.test.ts` checks
that every expected-diffs file has its cases file and a well-formed list.

## Running

`apps/parity/check.sh [bun test arguments]` (from WSL or CI, Docker only): the Python the gate and hub images run
(`gate/Dockerfile`'s `FROM`, full variant) with `gate/requirements.txt` and `hub/requirements.txt` in a cached venv, the
Bun of `.bun-version`, a Valkey of its own (`AGENTLAB_TEST_QUEUE`), the workspace installed from the frozen lock, then
`bun check -p apps/parity` (cases and expected diffs included) and `bun test apps/parity`. The Python parts run from
the repo mounted read-only (`AGENTLAB_PARITY_REPO`).

The cases start real Python, so they run only with `AGENTLAB_PARITY=1`. Elsewhere (`scripts/check.sh ts`, a plain
`bun test`) `describeParity` skips them and says why once; the harness's own tests always run.

## Writing a part's cases

```ts
// cases/gate.test.ts
import { afterAll, beforeAll, test } from 'bun:test';
import expected from '../expected-diffs/gate.ts';
import { both, describeParity, freePort, parity, pythonGate, tsService, workdir, writeCluster } from '../src/index.ts';

describeParity('gate', () => {
  const p = parity('gate', expected);
  let w, targets, services;
  beforeAll(async () => {
    w = workdir();
    const config = writeCluster(w.dir);
    const [py, ts] = [await freePort(), await freePort()];
    services = [
      await pythonGate({ port: py, config, allowNone: true }),
      await tsService('gate', { entry: 'apps/gate/src/main.ts', port: ts, env: {/* the TS gate's own names */} }),
    ];
    targets = { python: `http://127.0.0.1:${py}`, ts: `http://127.0.0.1:${ts}` };
  });
  afterAll(async () => {
    await Promise.all(services.map((s) => s.stop()));
    w.remove();
    p.finish(); // every expected difference happened somewhere
  });

  test('hub host, signed in', async () => {
    const r = await both(targets, { path: '/verify', headers: { 'x-forwarded-host': 'agents-hub.example.com' } });
    p.same('hub host, signed in', r.python, r.ts);
  });
});
```

```ts
// expected-diffs/gate.ts
import { ABSENT, expectedDiffs } from '../src/index.ts';

export default expectedDiffs([
  { path: 'headers.x-agentlab-proof', why: 'the proof carries its expiry second' },
  { path: 'body', case: 'pages', why: 'Fastify words its 404 differently', python: 'Not found\n' },
  {
    path: '["compose/*/docker-compose.yml"].content.services.queue',
    why: 'every TS stack has its own Valkey',
    python: ABSENT,
  },
]);
```

## The harness

| Module                | What it gives a case                                                                                                                                                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env.ts`              | `describeParity`, `ENABLED`, `REPO` (Python sources), `WORKSPACE` (TS sources), `PYTHON`                                                                                                                                                                                                                                                        |
| `process.ts`          | `startService` (ready by URL, socket or log line; only the env it is given, `TZ=UTC`; output kept for failures), `startPair` (both or neither), `runCommand` (exit, stdout, stderr, parsed JSON), `freePort`, `workdir`, `put` (fixtures, secrets with mode 0600)                                                                               |
| `python.ts`           | `pythonGate` (Cloudflare's certs and agents' onboarding answers fetched from the case's fakes: `jwks`, `onboarding`), `pythonHub` (its folders from the case's env), `pythonAccounts` (the case's port instead of 8790, the case's home, routes only unless `background`), `pythonAgentctl`; each takes a `prelude` of Python for other patches |
| `ts.ts`               | `tsService` (an app's entry on this Bun), `tsAgentctl` (the same inputs as `pythonAgentctl`)                                                                                                                                                                                                                                                    |
| `http.ts`             | `exchange`/`both` (no redirects followed; status, `content-type` as a media type, `location`, `x-agentlab-*`; cookies as name, set or cleared, attributes; JSON bodies parsed), `callRequest` (a `@agentlab/contracts` call as the request its client sends), unix sockets as targets                                                           |
| `tree.ts`             | `snapshot(dir)`: each file's mode and content parsed by kind (YAML, JSON, TOML, env files, systemd units, lines; binary as a hash; links not followed; folders with their modes)                                                                                                                                                                |
| `fixtures.ts`         | `writeCluster` (`@agentlab/cluster`'s example unless given), `writeSessionKey`, `signedIn` (the edge's pass 2 headers with the gate's proof, from `@agentlab/scope`)                                                                                                                                                                            |
| `fakes.ts`            | `fakeT3()`: T3's `t3` and `agent-t3` commands (put first on PATH by its `env`) and its MCP endpoint (`AGENT_T3_URL`), answering what the case sets with `cli`/`tool` (a token from `auth session issue` by default) and recording every call in order (`calls()`); give each build its own and compare their calls                              |
| `normalize.ts`        | `redact`, `sortLists`, `omit` at path patterns, for values that differ on every run                                                                                                                                                                                                                                                             |
| `expected.ts`         | `parity(key, expected)`: `same(label, python, ts)` fails on any unexplained difference, and on a case-scoped expected difference that did not happen; `finish()` fails on one that never happened at all; `expectedDiffs` checks a list where it is written                                                                                     |
| `paths.ts`, `diff.ts` | path patterns (`a.b[0]`, `[*]`, `*`, `**`, quoted keys with globs: `["compose/*/x.yml"]`) and the diff they match against                                                                                                                                                                                                                       |

An expected difference without `python`/`ts` covers its path and everything under it; with them it must name the value
itself and both checks must hold (a value compared deeply, `ABSENT`, or a function).
