// How each Python part starts outside its container, so a case only says what it changes: the inputs (config, secrets,
// home), and where the Python reached the internet or a fixed port, a fake of the case's own instead.
import { join } from 'node:path';
import { PYTHON, REPO } from './env.ts';
import type { CommandResult, CommandSpec, Service, ServiceSpec } from './process.ts';
import { runCommand, startService } from './process.ts';

// A Python string literal (JSON's string syntax is a subset of Python's).
function py(text: string): string {
  return JSON.stringify(text);
}

export interface PythonOptions {
  port: number;
  env?: Record<string, string>;
  prelude?: string; // Python run first in the same process: patches for fakes (see the helpers below)
  timeoutMs?: number;
}

function service(name: string, code: string, cwd: string, opts: PythonOptions, portEnv?: string): Promise<Service> {
  const spec: ServiceSpec = {
    name: `python ${name}`,
    cmd: [PYTHON, '-c', code],
    cwd,
    env: { ...opts.env, ...(portEnv ? { [portEnv]: String(opts.port) } : {}) },
    ready: { url: `http://127.0.0.1:${opts.port}/` },
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  };
  return startService(spec);
}

export interface GateOptions extends PythonOptions {
  config: string; // cluster.json
  secrets?: string; // the gate's secrets folder (session.key, the OIDC client): without it nothing signs proofs
  allowNone?: boolean; // auth.mode "none" (GATE_ALLOW_NONE=1)
  jwks?: string; // Cloudflare's certs URL, '{team}' replaced: a fake IdP instead of <team>.cloudflareaccess.com
  onboarding?: string; // an agent's onboarding URL, '{upstream}' replaced: instead of <upstream>:8790/api/onboarding
}

// The gate (python -m gate), its Cloudflare keys and agents' onboarding answers fetched where the case says.
export function pythonGate(opts: GateOptions): Promise<Service> {
  const patches: string[] = ['import json, urllib.request', 'import gate.tokens, gate.onboarding'];
  if (opts.jwks) {
    patches.push(
      `def _keys(team):\n    with urllib.request.urlopen(${py(opts.jwks)}.replace('{team}', team), timeout=10) as r:\n        return json.load(r)['keys']`,
      'gate.tokens.Keys.__init__.__defaults__ = (_keys, 30)',
    );
  }
  if (opts.onboarding) {
    patches.push(
      `def _done(upstream):\n    with urllib.request.urlopen(${py(opts.onboarding)}.replace('{upstream}', upstream.rstrip('/')), timeout=2) as r:\n        return bool(json.load(r).get('done'))`,
      'gate.onboarding.Onboarding.__init__.__defaults__ = (_done,)',
    );
  }
  const code = [...patches, opts.prelude ?? '', 'import runpy', "runpy.run_module('gate', run_name='__main__')"].join(
    '\n',
  );
  return service(
    'gate',
    code,
    join(REPO, 'gate'),
    {
      ...opts,
      env: {
        GATE_CONFIG: opts.config,
        ...(opts.secrets ? { GATE_SECRETS: opts.secrets } : {}),
        ...(opts.allowNone ? { GATE_ALLOW_NONE: '1' } : {}),
        ...opts.env,
      },
    },
    'GATE_PORT',
  );
}

// The hub's backend (hub/hub.py, no web build): its folders come from the case's env (HUB_CONFIG, NOTIFY_DATA,
// SECRETS_DIR, COMPANIONS_DIR, WATCH_DIR, RENDERED_DIR, HUB_GATE_KEY, HUB_AGENT_URL ...), as agentctl renders them.
export function pythonHub(opts: PythonOptions): Promise<Service> {
  const script = join(REPO, 'hub', 'hub.py');
  const code = [
    opts.prelude ?? '',
    'import runpy, sys',
    `sys.argv = [${py(script)}]`,
    `runpy.run_path(${py(script)}, run_name='__main__')`,
  ].join('\n');
  return service('hub', code, join(REPO, 'hub'), opts, 'HUB_PORT');
}

export interface AccountsOptions extends PythonOptions {
  home: string; // the agent's home (~/.config/agent, ~/.t3, ...)
  background?: boolean; // also start app.main's loops (pool, code mode, resumer, Docket, sign-in refresh); default off
}

// The agent's Accounts app (image/accounts/app.py) on the case's port instead of the fixed 8790; by default only its
// HTTP routes, since its loops drive tmux, T3 and Codex, which a parity run has no copy of.
export function pythonAccounts(opts: AccountsOptions): Promise<Service> {
  const image = join(REPO, 'image');
  const code = [
    'import sys',
    `sys.path.insert(0, ${py(join(image, 'accounts'))})`,
    `sys.path.append(${py(image)})`,
    opts.prelude ?? '',
    'import app',
    `app.PORT = ${opts.port}`,
    opts.background
      ? 'app.main()'
      : "from http.server import ThreadingHTTPServer\nThreadingHTTPServer(('127.0.0.1', app.PORT), app.Handler).serve_forever()",
  ].join('\n');
  return service('accounts', code, join(image, 'accounts'), { ...opts, env: { HOME: opts.home, ...opts.env } });
}

export interface AgentctlOptions extends Omit<CommandSpec, 'cmd'> {
  config?: string; // cluster.toml (AGENTLAB_CONFIG)
}

// agentctl (cli/agentctl) with these arguments; give --json to get its one result object in `json`.
export function pythonAgentctl(args: readonly string[], opts: AgentctlOptions = {}): Promise<CommandResult> {
  const { config, env, ...rest } = opts;
  return runCommand({
    ...rest,
    cmd: [PYTHON, join(REPO, 'cli', 'agentctl'), ...args],
    env: { ...(config ? { AGENTLAB_CONFIG: config } : {}), ...env },
  });
}
