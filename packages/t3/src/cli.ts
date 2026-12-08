// How agentlab reaches T3 in the agent: its CLI for starting chats and sending to them, its WebSocket RPC (on a
// short-lived token) for what the CLI can't do (answer a question, stop, change a chat's model, archive), and its own
// MCP tools for reading a chat's questions. Only this package runs them.
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Effect } from 'effect';
import { failure, T3Unreachable } from './errors.ts';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { binary, type Json } from './runtime.ts';

export interface Exec {
  code: number; // 124 when it timed out
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  input?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export type Run = (argv: string[], opts?: ExecOptions) => Promise<Exec>;

// Where T3 is and how to run its CLI.
export interface Reach {
  home: string; // T3's home (~/.t3)
  workspace: string; // where its CLI runs
  mcp: string; // its MCP endpoint (the RPC socket is on the same server)
  exec: Run;
}

// How T3's CLI is started and run: in the agent, in an agent's container from the host, or as the host agent.
export interface Cli {
  t3: string[]; // the argv that starts it
  exec: Run;
  cwd?: string;
  via: 'agent' | 'container' | 'host-agent';
}

// In the agent: the running server's own t3, from its workspace.
export function inAgent(r: Pick<Reach, 'home' | 'workspace' | 'exec'>): Cli {
  return { t3: [binary(r.home)], exec: r.exec, cwd: r.workspace, via: 'agent' };
}

// An agent's T3 from the host: through docker exec, as the agent, in `workdir`.
export function inContainer(container: string, workdir: string, exec: Run): Cli {
  return { t3: ['docker', 'exec', '-i', '-u', 'agent', '-w', workdir, container, 't3'], exec, via: 'container' };
}

// The host agent's T3: run with its HOME and PATH, from its workspace.
export function asHostAgent(home: string, workspace: string, path: string, exec: Run): Cli {
  return {
    t3: [binary(join(home, '.t3'))],
    exec: (argv, opts = {}) => exec(argv, { ...opts, env: { ...process.env, HOME: home, PATH: path } }),
    cwd: workspace,
    via: 'host-agent',
  };
}

// `t3 <args>` through the Cli.
export function t3(c: Cli, args: string[], opts: Omit<ExecOptions, 'cwd'> = {}): Promise<Exec> {
  return c.exec([...c.t3, ...args], { ...opts, ...(c.cwd ? { cwd: c.cwd } : {}) });
}

// `t3 <args>`: what it printed, or a failure in T3's own words (a timeout or a server that is down is unreachable, the
// rest a refusal).
export function ran(c: Cli, label: string, args: string[], timeoutMs: number) {
  return Effect.flatMap(
    Effect.tryPromise({ try: () => t3(c, args, { timeoutMs }), catch: (e) => failure(label, e) }),
    (done) => {
      if (done.code === 124) return Effect.fail(T3Unreachable.of(`${label}: t3 timed out`));
      if (done.code !== 0) return Effect.fail(failure(label, `${done.stdout}${done.stderr}`.trim().slice(-200)));
      return Effect.succeed(done.stdout);
    },
  );
}

export interface Threaded {
  ok: boolean;
  out: Json; // what `t3 thread` printed (JSON), or {raw} / {error}
  stderr: string;
  timedOut: boolean;
}

// What `t3 thread start` takes: the chat's title (cut to 120), model and worktree arguments, and its project.
export interface StartArgs {
  project: string;
  title?: string;
  model?: string[];
  tree?: string[];
  wait?: boolean; // T3 answers once the first turn is over
}

// `t3 thread start` arguments, its prompt on stdin.
export function startArgs(s: StartArgs): string[] {
  return [
    'start',
    '--json',
    ...(s.title ? ['--title', s.title.slice(0, 120)] : []),
    ...(s.model ?? []),
    ...(s.tree ?? []),
    ...(s.wait ? ['--wait'] : []),
    s.project,
    '-',
  ];
}

// `t3 thread send` arguments for a message into `thread`, the message on stdin.
export function sendArgs(thread: string): string[] {
  return ['send', '--json', thread, '-'];
}

// `t3 thread <args>` with message on stdin.
export async function thread(c: Cli, args: string[], message: string, timeoutMs = 90_000): Promise<Threaded> {
  const done = await t3(c, ['thread', ...args], { input: message, timeoutMs });
  let out: Json;
  try {
    const parsed: unknown = JSON.parse(done.stdout);
    out = isRecord(parsed) ? parsed : { result: parsed };
  } catch {
    out = { raw: done.stdout.slice(-2000) };
  }
  return { ok: done.code === 0, out, stderr: done.stderr.slice(-1000), timedOut: done.code === 124 };
}

// Why a `t3 thread` call failed, in T3's own words (or that it timed out).
export function threadFailure(r: Threaded, fallback: string): string {
  if (r.timedOut) return 't3 timed out';
  return (str(r.out['error']) || str(r.out['message']) || str(r.out['raw']) || r.stderr || fallback).slice(0, 300);
}

// Runs work on a 5-minute T3 bearer token (reading and operating chats only), revoked straight after. T3 takes an
// `mcp-client` token only on /mcp, and any other only off it.
async function withToken<T>(r: Reach, label: string, subject: string, work: (token: string) => Promise<T>): Promise<T> {
  const c = inAgent(r);
  const issued = await t3(
    c,
    [
      'auth',
      'session',
      'issue',
      '--json',
      '--ttl',
      '5m',
      '--label',
      label,
      '--subject',
      subject,
      '--scope',
      'orchestration:read',
      '--scope',
      'orchestration:operate',
    ],
    { timeoutMs: 30_000 },
  );
  let got: unknown;
  try {
    got = JSON.parse(issued.stdout);
  } catch {
    throw new Error(`token: ${(issued.stderr || issued.stdout).slice(-300)}`);
  }
  const t = isRecord(got) ? got : {};
  const token = str(t['token']) || str(t['accessToken']) || str(t['bearerToken']);
  const session = str(t['sessionId']) || str(t['id']);
  try {
    return await work(token);
  } finally {
    if (session) await t3(c, ['auth', 'session', 'revoke', session], { timeoutMs: 30_000 });
  }
}

// T3's own MCP tools, for what `t3 thread` can't do.
export interface Tools {
  call(name: string, args: Json): Promise<unknown>;
}

// Runs work with T3's tools. They only read here: an MCP token is held to approval-required mode, and T3 refuses it
// any change to a chat that runs above that (every chat here runs in auto), so changes go through orchestrate.
export function withTools<T>(r: Reach, label: string, work: (t3: Tools) => Promise<T>): Promise<T> {
  return withToken(r, label, 'mcp-client', async (token) => {
    const client = new Client({ name: 'companion-bridge', version: '1' });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(r.mcp), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      await client.connect(transport, { timeout: 60_000 });
      return await work({
        call: async (name, args) => {
          const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
          const content = Array.isArray(res['content']) ? (res['content'] as unknown[]) : [];
          const text = content.map((c) => (isRecord(c) ? str(c['text']) : '')).join('');
          if (res['isError']) throw new Error(text.slice(0, 400));
          if (res['structuredContent'] !== undefined) return res['structuredContent'];
          try {
            return JSON.parse(text) as unknown;
          } catch {
            return text;
          }
        },
      });
    } finally {
      await client.close().catch(() => undefined);
    }
  });
}

// T3's WebSocket RPC, as its own app speaks it.
export function socketOf(mcp: string): string {
  const url = new URL('/ws?orchestrationProtocol=2', mcp);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

// A failed RPC's reason, from its Effect cause ([{_tag: 'Fail', error: {message, detail}}] or a defect).
function causeText(cause: unknown): string {
  const first: unknown = Array.isArray(cause) ? cause[0] : cause;
  const error = isRecord(first) ? (first['error'] ?? first['defect']) : undefined;
  const text = isRecord(error) ? str(error['detail']) || str(error['message']) : str(error);
  return (text || JSON.stringify(cause) || 'T3 refused it').slice(0, 400);
}

// Sends one orchestration command over T3's WebSocket RPC; its result, or why T3 refused it.
export function dispatchCommand(url: string, token: string, command: Json, timeoutMs = 30_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    let settled = false;
    const end = (error: Error | undefined, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      end(new Error('T3 did not answer in time'));
    }, timeoutMs);
    ws.addEventListener('open', () => {
      const request = { _tag: 'Request', id: '1', tag: 'orchestration.dispatchCommand', payload: command, headers: [] };
      ws.send(JSON.stringify(request));
    });
    ws.addEventListener('message', (e: MessageEvent) => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (!isRecord(msg) || msg['_tag'] !== 'Exit' || msg['requestId'] !== '1') return;
      const exit = isRecord(msg['exit']) ? msg['exit'] : {};
      if (exit['_tag'] === 'Success') end(undefined, exit['value']);
      else end(new Error(causeText(exit['cause'])));
    });
    ws.addEventListener('close', (e: CloseEvent) => {
      end(new Error(`T3 closed the connection (${e.reason || e.code})`));
    });
  });
}

// One command on a token of its own, as `subject`: a fresh command id unless the command carries one (a keyed message).
export async function orchestrate(r: Reach, label: string, command: Json): Promise<unknown> {
  const commandId = str(command['commandId']) || `agentlab:${crypto.randomUUID()}`;
  return withToken(r, label, 'agentlab-accounts', (token) =>
    dispatchCommand(socketOf(r.mcp), token, { ...command, commandId }),
  );
}

// What `agent-t3 <args>` (the agent's T3 helper) prints, parsed; undefined when it fails or prints no JSON.
export async function agentT3(r: Reach, ...args: string[]): Promise<unknown> {
  const done = await r.exec(['agent-t3', ...args], { timeoutMs: 120_000 });
  if (done.code !== 0) return undefined;
  try {
    return JSON.parse(done.stdout) as unknown;
  } catch {
    return undefined;
  }
}

// `message.dispatch` for T3's orchestration socket: a message into a chat under ids derived from `key`, so T3's
// command receipts take it once however often it is sent, and a read sees it by its message id.
export function dispatchOf(thread: string, key: string, text: string): Json {
  return {
    type: 'message.dispatch',
    commandId: `agentlab:${key}`,
    messageId: messageIdOf(key),
    threadId: thread,
    text,
    attachments: [],
    createdBy: 'agent',
    creationSource: 'mcp',
    dispatchMode: { type: 'queue_after_active' },
  };
}

export function messageIdOf(key: string): string {
  return `message:agentlab:${key}`;
}
