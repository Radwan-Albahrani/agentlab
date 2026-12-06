// Fakes for the Accounts app's tests: a home of its own, the commands it runs, the sign-in sessions.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logger } from '@agentlab/log';
import type { Ctx } from './ctx.ts';
import { agentEnv, pathsOf, type AgentEnv } from './env.ts';
import { Logins, type Sessions } from './logins.ts';
import type { Exec, ExecOptions, Ran, Shell } from './shell.ts';

export class FakeShell implements Shell {
  ran: string[] = [];
  execs: { argv: string[]; opts: ExecOptions }[] = [];
  replies = new Map<string, Ran>(); // command prefix -> what it prints
  answer: (argv: string[], opts: ExecOptions) => Exec | undefined = () => undefined;

  run(cmd: string): Promise<Ran> {
    this.ran.push(cmd);
    for (const [prefix, reply] of this.replies) if (cmd.startsWith(prefix)) return Promise.resolve(reply);
    return Promise.resolve({ code: 0, out: '' });
  }

  exec(argv: string[], opts: ExecOptions = {}): Promise<Exec> {
    this.execs.push({ argv, opts });
    return Promise.resolve(this.answer(argv, opts) ?? { code: 0, stdout: '', stderr: '' });
  }
}

export class FakeSessions implements Sessions {
  screens = new Map<string, string>(); // flow -> its screen while its session runs
  calls: string[][] = [];

  active(flow: string): Promise<boolean> {
    return Promise.resolve(this.screens.has(flow));
  }
  screen(flow: string): Promise<string> {
    return Promise.resolve(this.screens.get(flow) ?? '');
  }
  start(flow: string, cmd: string): Promise<void> {
    this.calls.push(['start', flow, cmd]);
    this.screens.set(flow, '');
    return Promise.resolve();
  }
  stop(flow: string): Promise<void> {
    this.calls.push(['stop', flow]);
    this.screens.delete(flow);
    return Promise.resolve();
  }
  type(flow: string, text: string): Promise<void> {
    this.calls.push(['type', flow, text]);
    return Promise.resolve();
  }
  key(flow: string, name: string): Promise<void> {
    this.calls.push(['key', flow, name]);
    return Promise.resolve();
  }
}

export const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

export interface TestCtx extends Ctx {
  sh: FakeShell;
  sessions: FakeSessions;
}

export function testCtx(env: Partial<AgentEnv> = {}): TestCtx {
  const home = mkdtempSync(join(tmpdir(), 'agent-home-'));
  // installed and starting, as in the image; a test of a missing one names another path
  const program = join(home, 'codebase-memory-mcp');
  writeFileSync(program, '#!/bin/sh\necho "codebase-memory-mcp 0.12.1"\n', { mode: 0o755 });
  const base = {
    ...agentEnv({
      HOME: home,
      AGENT_ID: 'sara',
      AGENT_OWNER: 'sara@example.com',
      AGENT_CODEBASE_MEMORY: program,
      AGENT_APPROVERS: join(home, 'approvers'), // empty: nothing is approved unless a test writes a key there
    }),
    ...env,
  };
  const paths = { ...pathsOf(home, base.codexHome), ghWired: join(home, 'gh-post-done'), flash: join(home, 'flash') };
  const sessions = new FakeSessions();
  return {
    env: base,
    paths,
    sh: new FakeShell(),
    sessions,
    logins: new Logins(sessions),
    log: quiet,
    now: () => Date.now() / 1000,
    fetch: () => Promise.reject(new Error('no network in tests')),
  };
}

export const LATE = Symbol('late');

// What `work` settles to, or LATE when it takes longer than ms.
export async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => {
      resolve(LATE);
    }, ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

// Stops what a test world started (pipeline steps, mention runs), waits for it to end, then closes its database; one
// still going after the stop fails the test instead of reaching tests that run after it.
export async function stopAll(
  stopping: AbortController,
  started: Promise<unknown>[],
  close: () => void,
): Promise<void> {
  stopping.abort();
  const ended = await within(Promise.allSettled(started), 2000);
  close();
  if (ended === LATE) throw new Error('a loop went on after its test stopped it');
}

export async function until<T>(read: () => Promise<T> | T, ok: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await Bun.sleep(25);
  }
}

export interface FakeMcp {
  url: string; // the MCP endpoint, for ctx.env.t3Mcp
  calls: { tool: string; arguments: Record<string, unknown> }[];
  stop: () => void;
}

// What is at path in parsed JSON or TOML, or undefined.
export function dig(value: unknown, ...path: (string | number)[]): unknown {
  let at = value;
  for (const key of path) {
    if (typeof at !== 'object' || at === null) return undefined;
    at = (at as Record<string | number, unknown>)[key];
  }
  return at;
}

// T3 as the bridge uses it: each MCP tool answers with what `tools` gives it (an Error is a tool error), and each
// command over its WebSocket RPC with what `tools[command.type]` gives (an Error is T3 refusing it, in T3's words).
export function fakeT3Mcp(tools: Record<string, (args: Record<string, unknown>) => unknown>): FakeMcp {
  const calls: FakeMcp['calls'] = [];
  const rpc = (id: unknown, result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
  const exitOf = (value: unknown) =>
    value instanceof Error
      ? { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { message: 'Failed to dispatch', detail: value.message } }] }
      : { _tag: 'Success', value };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req, srv) => {
      if (req.headers.get('authorization') !== 'Bearer t0k') return new Response('no', { status: 401 });
      const url = new URL(req.url);
      if (url.pathname === '/ws') {
        if (url.searchParams.get('orchestrationProtocol') !== '2') return new Response(null, { status: 426 });
        return srv.upgrade(req) ? undefined : new Response(null, { status: 400 });
      }
      if (req.method === 'DELETE') return new Response(null, { status: 200 });
      if (req.method !== 'POST') return new Response(null, { status: 405 });
      const msg = (await req.json()) as { id?: unknown; method?: string; params?: Record<string, unknown> };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      if (msg.method === 'initialize') {
        return rpc(msg.id, {
          protocolVersion: msg.params?.['protocolVersion'],
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-t3', version: '1' },
        });
      }
      const name = String(msg.params?.['name']);
      const args = (msg.params?.['arguments'] ?? {}) as Record<string, unknown>;
      calls.push({ tool: name, arguments: args });
      const tool = tools[name];
      const value = tool ? tool(args) : new Error(`no tool ${name}`);
      if (value instanceof Error)
        return rpc(msg.id, { isError: true, content: [{ type: 'text', text: value.message }] });
      return rpc(msg.id, { content: [{ type: 'text', text: JSON.stringify(value ?? null) }] });
    },
    websocket: {
      message: (ws, data) => {
        const msg = JSON.parse(String(data)) as { id: string; tag: string; payload: Record<string, unknown> };
        if (msg.tag !== 'orchestration.dispatchCommand') return;
        const type = String(msg.payload['type']);
        calls.push({ tool: type, arguments: msg.payload });
        const command = tools[type];
        ws.send(JSON.stringify({ _tag: 'Exit', requestId: msg.id, exit: exitOf(command ? command(msg.payload) : {}) }));
      },
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    calls,
    stop: () => {
      void server.stop(true);
    },
  };
}

// `t3 auth session issue` hands out the fake endpoint's token; revoking it is noted.
export function t3Sessions(sh: FakeShell): void {
  const before = sh.answer;
  sh.answer = (argv, opts) => {
    if (argv[1] === 'auth' && argv[3] === 'issue')
      return { code: 0, stdout: JSON.stringify({ token: 't0k', sessionId: 's1' }), stderr: '' };
    return before(argv, opts);
  };
}
