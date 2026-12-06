// The agent's T3: its CLI for starting chats and sending to them, its WebSocket RPC (with a short-lived token) for
// what the CLI can't do (answer a question, stop, change a chat's model, archive), its own MCP tools for reading a
// chat's questions, and its database read-only for whether a chat still runs.
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { epoch, Message, newestOwnerChat, parentOf, Run, SETTLED, Thread, readT3 } from '@agentlab/t3db';
import { and, desc, eq, inArray, max, notInArray } from 'drizzle-orm';
import type { Ctx } from './ctx.ts';
import { isRecord, readJsonLoose, readText, str } from './files.ts';

const LOW_EFFORT: Record<string, string> = { claudeAgent: 'effort=low', codex: 'reasoningEffort=low' }; // by driver
const SONNET = 'claude-sonnet-5-5'; // a companion's standard model

// The running server's version ('' when T3 isn't running or never ran).
export function serverVersion(t3Home: string): string {
  const runtime = readJsonLoose(join(t3Home, 'userdata', 'server-runtime.json'));
  return isRecord(runtime) ? str(runtime['serverVersion']) : '';
}

// Whether the running server is at least `min` (as [major, minor, patch]).
export function atLeast(version: string, min: number[]): boolean {
  const got = (/^(\d+)\.(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
  if (got.length !== 3) return false;
  for (let i = 0; i < 3; i++) if ((got[i] ?? 0) !== (min[i] ?? 0)) return (got[i] ?? 0) > (min[i] ?? 0);
  return true;
}

// The running server's own t3: a newer installed CLI refuses its database until the server restarts onto it.
export function binary(t3Home: string): string {
  const v = serverVersion(t3Home);
  if (!v || v.includes('/')) return 't3';
  const path = join(t3Home, 'runtime', 'versions', v, 't3');
  try {
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return 't3';
  }
}

export type Json = Record<string, unknown>;

export interface Threaded {
  ok: boolean;
  out: Json; // what `t3 thread` printed (JSON), or {raw} / {error}
  stderr: string;
  timedOut: boolean;
}

// `t3 thread <args>` with message on stdin.
export async function thread(ctx: Ctx, args: string[], message: string): Promise<Threaded> {
  const r = await ctx.sh.exec([binary(ctx.paths.t3Home), 'thread', ...args], {
    input: message,
    cwd: ctx.env.workspace,
    timeoutMs: 90_000,
  });
  let out: Json;
  try {
    const parsed: unknown = JSON.parse(r.stdout);
    out = isRecord(parsed) ? parsed : { result: parsed };
  } catch {
    out = { raw: r.stdout.slice(-2000) };
  }
  return { ok: r.code === 0, out, stderr: r.stderr.slice(-1000), timedOut: r.code === 124 };
}

export function t3Settings(ctx: Ctx): Json {
  const got = readJsonLoose(ctx.paths.t3Settings);
  return isRecord(got) ? got : {};
}

export function defaultSelection(ctx: Ctx): Json | undefined {
  const s = t3Settings(ctx)['defaultModelSelection'];
  return isRecord(s) ? s : undefined;
}

// T3's quick text model when it runs on the default model's provider and is another model (a chat can switch models
// within its provider only).
export function fastModel(ctx: Ctx): Json | undefined {
  const s = t3Settings(ctx);
  const def = isRecord(s['defaultModelSelection']) ? s['defaultModelSelection'] : {};
  const fast = isRecord(s['textGenerationModelSelection']) ? s['textGenerationModelSelection'] : {};
  const same = str(fast['instanceId']) !== '' && fast['instanceId'] === def['instanceId'];
  return same && str(fast['model']) && fast['model'] !== def['model'] ? fast : undefined;
}

function driverOf(ctx: Ctx, instance: string): string {
  const instances = t3Settings(ctx)['providerInstances'];
  const one = isRecord(instances) && isRecord(instances[instance]) ? instances[instance] : {};
  return str(one['driver']) || instance;
}

// `t3 thread start` flags for the fast model at low effort; [] (the default model) when there is none.
export function fastArgs(ctx: Ctx): string[] {
  const fast = fastModel(ctx);
  if (!fast) return [];
  const instance = str(fast['instanceId']);
  const effort = LOW_EFFORT[driverOf(ctx, instance)];
  return ['--provider', instance, '--model', str(fast['model']), ...(effort ? ['--option', effort] : [])];
}

// Sonnet on the default model's instance when that runs Claude and is another model; T3 has no setting for it.
export function standardModel(ctx: Ctx): Json | undefined {
  const def = defaultSelection(ctx);
  const instance = str(def?.['instanceId']);
  if (!instance || driverOf(ctx, instance) !== 'claudeAgent' || def?.['model'] === SONNET) return undefined;
  return { instanceId: instance, model: SONNET };
}

// `t3 thread start` flags for Sonnet at T3's default effort; [] (the default model) when there is none.
export function standardArgs(ctx: Ctx): string[] {
  const standard = standardModel(ctx);
  return standard ? ['--provider', str(standard['instanceId']), '--model', SONNET] : [];
}

// A new chat (fast: on T3's quick model): its thread id, or why not.
export async function startChat(
  ctx: Ctx,
  project: string,
  title: string,
  message: string,
  fast = false,
): Promise<{ thread: string } | { error: string }> {
  const model = fast ? fastArgs(ctx) : [];
  const r = await thread(ctx, ['start', '--json', '--title', title.slice(0, 120), ...model, project, '-'], message);
  const tid = str(r.out['threadId']);
  if (r.ok && tid) return { thread: tid };
  if (r.timedOut) return { error: 't3 timed out' };
  return { error: (str(r.out['error']) || str(r.out['raw']) || r.stderr || 'T3 did not start it').slice(0, 300) };
}

export async function sendChat(ctx: Ctx, threadId: string, message: string): Promise<boolean> {
  return (await thread(ctx, ['send', '--json', threadId, '-'], message)).ok;
}

// Whether the chat has a run without a finished status.
export function chatRunning(ctx: Ctx, threadId: string): boolean {
  return (
    readT3(ctx.paths.t3Db, (db) =>
      db
        .select({ id: Run.runId })
        .from(Run)
        .where(and(eq(Run.threadId, threadId), notInArray(Run.status, SETTLED)))
        .limit(1)
        .all(),
    ).length > 0
  );
}

export interface ChatRuns {
  going: { thread: string; status: string }[]; // its runs, and those of chats it started, with no finished status
  last: string; // the status of its own newest run ('' : none)
}

// What T3's database shows of the chat's runs and of the chats it started (which T3's stop stops with it).
export function chatRuns(ctx: Ctx, threadId: string): ChatRuns {
  return readT3(ctx.paths.t3Db, (db) => {
    const kids = db
      .select({ id: Thread.threadId })
      .from(Thread)
      .where(eq(parentOf(Thread.payload), threadId))
      .all()
      .map((t) => t.id);
    const going = db
      .select({ thread: Run.threadId, status: Run.status })
      .from(Run)
      .where(and(inArray(Run.threadId, [threadId, ...kids]), notInArray(Run.status, SETTLED)))
      .all()
      .map((r) => ({ thread: r.thread, status: r.status ?? '' }));
    const last = db
      .select({ status: Run.status })
      .from(Run)
      .where(eq(Run.threadId, threadId))
      .orderBy(desc(Run.requestedAt))
      .limit(1)
      .get();
    return { going, last: last?.status ?? '' };
  });
}

// When the chat, or a chat it started, last showed activity (a change, a run asked or ended, a message), in epoch
// seconds; 0 when T3 shows none.
export function chatActivity(ctx: Ctx, threadId: string): number {
  return readT3(ctx.paths.t3Db, (db) => {
    const kids = db
      .select({ id: Thread.threadId })
      .from(Thread)
      .where(eq(parentOf(Thread.payload), threadId))
      .all()
      .map((t) => t.id);
    const threads = [threadId, ...kids];
    const changed = db
      .select({ at: max(Thread.updatedAt) })
      .from(Thread)
      .where(inArray(Thread.threadId, threads))
      .get();
    const ran = db
      .select({ asked: max(Run.requestedAt), ended: max(Run.completedAt) })
      .from(Run)
      .where(inArray(Run.threadId, threads))
      .get();
    const said = db
      .select({ at: max(Message.createdAt) })
      .from(Message)
      .where(inArray(Message.threadId, threads))
      .get();
    return Math.max(epoch(changed?.at), epoch(ran?.asked), epoch(ran?.ended), epoch(said?.at));
  });
}

// T3's environment id and the owner's newest chat, for links into the T3 app ('' each until there is one).
export function appIds(ctx: Ctx): { environment: string; newest: string } {
  const environment = (readText(join(ctx.paths.t3Home, 'userdata', 'environment-id')) ?? '').trim();
  let newest = '';
  try {
    newest = readT3(ctx.paths.t3Db, newestOwnerChat);
  } catch {
    newest = ''; // no database yet
  }
  return { environment, newest };
}

// T3's own MCP tools, for what `t3 thread` can't do.
export interface Tools {
  call(name: string, args: Json): Promise<unknown>;
}

const CHAT_SCOPES = ['orchestration:read', 'orchestration:operate'];

// Runs work on a 5-minute T3 bearer token (reading and operating chats, unless scopes says otherwise), revoked
// straight after. T3 takes an `mcp-client` token only on /mcp, and any other only off it.
export async function withToken<T>(
  ctx: Ctx,
  label: string,
  subject: string,
  work: (token: string) => Promise<T>,
  scopes = CHAT_SCOPES,
): Promise<T> {
  const bin = binary(ctx.paths.t3Home);
  const issued = await ctx.sh.exec(
    [
      bin,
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
      ...scopes.flatMap((s) => ['--scope', s]),
    ],
    { cwd: ctx.env.workspace, timeoutMs: 30_000 },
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
    if (session)
      await ctx.sh.exec([bin, 'auth', 'session', 'revoke', session], { cwd: ctx.env.workspace, timeoutMs: 30_000 });
  }
}

// Runs work with T3's tools. They only read here: an MCP token is held to approval-required mode, and T3 refuses it
// any change to a chat that runs above that (every chat here runs in auto), so changes go through orchestrate.
export function withTools<T>(ctx: Ctx, label: string, work: (t3: Tools) => Promise<T>): Promise<T> {
  return withToken(ctx, label, 'mcp-client', async (token) => {
    const client = new Client({ name: 'companion-bridge', version: '1' });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(ctx.env.t3Mcp), {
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
export function t3Socket(ctx: Ctx): string {
  const url = new URL('/ws?orchestrationProtocol=2', ctx.env.t3Mcp);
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
  return rpc(url, token, 'orchestration.dispatchCommand', command, timeoutMs);
}

// One call of T3's WebSocket RPC (`tag` as T3's own app names it); its result, or why T3 refused it.
export function rpc(url: string, token: string, tag: string, payload: Json, timeoutMs = 30_000): Promise<unknown> {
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
      const request = { _tag: 'Request', id: '1', tag, payload, headers: [] };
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

// One change to a chat, made the way the owner makes it in T3's app: a token T3 holds to a mode can't change a chat
// that runs in a broader one, and only T3's own CLI and its OAuth sign-in can issue a broader token.
export async function orchestrate(ctx: Ctx, label: string, command: Json): Promise<void> {
  await withToken(ctx, label, 'agentlab-accounts', (token) =>
    dispatchCommand(t3Socket(ctx), token, { ...command, commandId: `agentlab:${crypto.randomUUID()}` }),
  );
}

// Answers every question the chat waits on with message; false when it waits on none.
export async function answer(ctx: Ctx, threadId: string, message: string): Promise<boolean> {
  const replies = await withTools(ctx, 'companion answer', async (t3) => {
    const listed = await t3.call('t3_pending_request_list', { threadId });
    const pending = isRecord(listed) && Array.isArray(listed['requestIds']) ? listed['requestIds'].map(str) : [];
    const out: { requestId: string; answers: Record<string, string> }[] = [];
    for (const requestId of pending) {
      const read = await t3.call('t3_pending_request_read', { threadId, requestId });
      const questions = isRecord(read) && Array.isArray(read['questions']) ? read['questions'].filter(isRecord) : [];
      const answers: Record<string, string> = {};
      for (const q of questions) answers[str(q['id'])] = message;
      if (!questions.length) answers['0'] = message;
      out.push({ requestId, answers });
    }
    return out;
  });
  for (const r of replies)
    await orchestrate(ctx, 'companion answer', { type: 'runtime-request.respond', threadId, ...r });
  return replies.length > 0;
}

// Stops the chat like T3's Stop: its run, the messages queued after it, and the tasks it started.
export async function interrupt(ctx: Ctx, threadId: string): Promise<void> {
  await orchestrate(ctx, 'companion stop', { type: 'thread.stop', threadId, reason: 'Stopped by agentlab' });
}

// The chat's next turn runs on this model (T3 modelSelection, on the chat's own provider), with the same conversation.
export async function configure(ctx: Ctx, threadId: string, modelSelection: Json): Promise<void> {
  await orchestrate(ctx, 'companion model', { type: 'thread.model-selection.set', threadId, modelSelection });
}

// A finished chat, out of the way in T3's thread list.
export async function archive(ctx: Ctx, threadId: string): Promise<void> {
  await orchestrate(ctx, 'companion archive', { type: 'thread.archive', threadId });
}

// What `agent-t3 <args>` prints, parsed; undefined when it fails or prints no JSON (callers check the shape).
export async function agentT3(ctx: Ctx, ...args: string[]): Promise<unknown> {
  const r = await ctx.sh.exec(['agent-t3', ...args], { timeoutMs: 120_000 });
  if (r.code !== 0) return undefined;
  try {
    return JSON.parse(r.stdout) as unknown;
  } catch {
    return undefined;
  }
}
