// The agent's T3: its CLI for starting chats and sending to them, its WebSocket RPC (with a short-lived token) for
// what the CLI can't do (answer a question, stop, change a chat's model, archive), its own MCP tools for reading a
// chat's questions, and its database read-only for whether a chat still runs.
import { accessSync, constants, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EFFORT_OPTION } from '@agentlab/contracts/bridge';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  epoch,
  Message,
  newestOwnerChat,
  parentOf,
  Request,
  Run,
  SETTLED,
  Thread,
  TurnItem,
  readT3,
} from '@agentlab/t3db';
import { dispatchOf, landed, messageIdOf, readTurn, startedWith, type Turn } from '@agentlab/t3db/turns';
import { watch, type WatchAsk, type Watched } from '@agentlab/t3db/watch';
import { and, desc, eq, inArray, like, max, notInArray, sql } from 'drizzle-orm';
import type { Models } from '@agentlab/review/brief';
import type { Pick } from '@agentlab/review/triage';
import type { Ctx } from './ctx.ts';
import { isRecord, readJsonLoose, readText, str } from './files.ts';

const SONNET = 'claude-sonnet-5-5'; // a companion's standard model

// The models a review's children run on, by ladder tier.
export const REVIEW_MODELS: Models = { haiku: 'claude-haiku-5-5', sonnet: SONNET, opus: 'claude-opus-5-5' };

// The running server's own t3: a newer installed CLI refuses its database until the server restarts onto it.
export function binary(t3Home: string): string {
  const runtime = readJsonLoose(join(t3Home, 'userdata', 'server-runtime.json'));
  const v = isRecord(runtime) ? str(runtime['serverVersion']) : '';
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

// `t3 thread start` flags for a reasoning effort on a provider instance: its driver's own option; [] when it has none.
export function effortArgs(ctx: Ctx, instance: string, effort: string | undefined): string[] {
  const option = EFFORT_OPTION[driverOf(ctx, instance)];
  return option && effort ? ['--option', `${option}=${effort}`] : [];
}

// `t3 thread start` flags for the fast model at low effort; [] (the default model) when there is none.
export function fastArgs(ctx: Ctx): string[] {
  const fast = fastModel(ctx);
  if (!fast) return [];
  const instance = str(fast['instanceId']);
  return ['--provider', instance, '--model', str(fast['model']), ...effortArgs(ctx, instance, 'low')];
}

// Sonnet on the default model's instance when that runs Claude and is another model; T3 has no setting for it.
export function standardModel(ctx: Ctx): Json | undefined {
  const def = defaultSelection(ctx);
  const instance = str(def?.['instanceId']);
  if (!instance || driverOf(ctx, instance) !== 'claudeAgent' || def?.['model'] === SONNET) return undefined;
  return { instanceId: instance, model: SONNET };
}

// `t3 thread start` flags for Sonnet at `effort` (the model's default when none); [] (the default model) when there is
// no Sonnet to pick.
export function standardArgs(ctx: Ctx, effort?: string): string[] {
  const standard = standardModel(ctx);
  if (!standard) return [];
  const instance = str(standard['instanceId']);
  return ['--provider', instance, '--model', SONNET, ...effortArgs(ctx, instance, effort)];
}

// `t3 thread start` flags for the default model at `effort`; [] (T3's own defaults) when none is asked for.
export function defaultArgs(ctx: Ctx, effort?: string): string[] {
  const def = defaultSelection(ctx);
  const instance = str(def?.['instanceId']);
  const model = str(def?.['model']);
  return instance && model && effort
    ? ['--provider', instance, '--model', model, ...effortArgs(ctx, instance, effort)]
    : [];
}

// A worktree T3 makes for a new chat: on `branch`, from `base` (the project's default branch when none).
export interface Tree {
  branch: string;
  base?: string;
}

// The project's default branch as origin names it ('HEAD' when the folder has no origin to say).
async function defaultBase(ctx: Ctx, project: string): Promise<string> {
  const r = await ctx.sh.exec(['git', '-C', project, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
    timeoutMs: 30_000,
  });
  return r.code === 0 ? r.stdout.trim() || 'HEAD' : 'HEAD';
}

// Whether the default model runs on Claude: the review ladder's models are Claude's.
export function claudeDefault(ctx: Ctx): boolean {
  const instance = str(defaultSelection(ctx)?.['instanceId']);
  return instance !== '' && driverOf(ctx, instance) === 'claudeAgent';
}

// A review's lead chat on its ladder pick: Sonnet, or the default model (Opus) at the pick's effort.
export function pickArgs(ctx: Ctx, pick: Pick): string[] {
  if (pick.model !== 'sonnet') return defaultArgs(ctx, pick.effort);
  const args = standardArgs(ctx, pick.effort);
  return args.length ? args : defaultArgs(ctx, pick.effort); // the default already is Sonnet
}

// A new chat (fast: on T3's quick model; standard: on Sonnet when the default is Claude; a pick: that ladder model at
// its effort; tree: in a worktree T3 makes and owns): its thread id, or why not.
export async function startChat(
  ctx: Ctx,
  project: string,
  title: string,
  message: string,
  fast: boolean | 'standard' | Pick = false,
  tree?: Tree,
): Promise<{ thread: string } | { error: string }> {
  const model =
    typeof fast === 'object'
      ? pickArgs(ctx, fast)
      : fast === 'standard'
        ? standardArgs(ctx)
        : fast
          ? fastArgs(ctx)
          : [];
  const worktree = tree ? ['--worktree', tree.base || (await defaultBase(ctx, project)), '--branch', tree.branch] : [];
  const r = await thread(
    ctx,
    ['start', '--json', '--title', title.slice(0, 120), ...model, ...worktree, project, '-'],
    message,
  );
  const tid = str(r.out['threadId']);
  if (r.ok && tid) return { thread: tid };
  return { error: failure(r, 'T3 did not start it') };
}

// Why a `t3 thread` call failed, in T3's own words (or that it timed out).
function failure(r: Threaded, fallback: string): string {
  if (r.timedOut) return 't3 timed out';
  return (str(r.out['error']) || str(r.out['message']) || str(r.out['raw']) || r.stderr || fallback).slice(0, 300);
}

export type Sent = { ok: true } | { ok: false; why: string };

// A message into the chat: whether T3 took it, else why not (a timeout may still have delivered it: see chatActivity).
export async function sendChat(ctx: Ctx, threadId: string, message: string): Promise<Sent> {
  const r = await thread(ctx, ['send', '--json', threadId, '-'], message);
  return r.ok ? { ok: true } : { ok: false, why: failure(r, 'T3 did not take it') };
}

// A message into the chat under ids from `key` (T3's command receipts take it once, however often it is sent): whether
// T3 took it, else why not. A busy chat gets it as its next turn.
export async function dispatchChat(ctx: Ctx, threadId: string, key: string, message: string): Promise<Sent> {
  try {
    await withToken(ctx, 'docket send', 'agentlab-accounts', (token) =>
      dispatchCommand(t3Socket(ctx), token, dispatchOf(threadId, key, message)),
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, why: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
}

// The chat's turn as T3's database shows it.
export function chatTurn(ctx: Ctx, threadId: string): Turn {
  return readT3(ctx.paths.t3Db, (db) => readTurn(db, threadId, serverStarted(ctx)));
}

// Which of the messages sent under these keys T3 has.
export function landedKeys(ctx: Ctx, keys: readonly string[]): Set<string> {
  const ids = new Map(keys.map((k) => [messageIdOf(k), k]));
  const found = readT3(ctx.paths.t3Db, (db) => landed(db, [...ids.keys()]));
  return new Set([...found].map((id) => ids.get(id) ?? ''));
}

// A new chat for `key` (its first message ends with it): the one T3 already made for it if a start was cut off, else a
// new one.
export async function startKeyed(
  ctx: Ctx,
  key: string,
  since: number,
  project: string,
  title: string,
  message: string,
  fast: boolean | 'standard' | Pick = false,
  tree?: Tree,
): Promise<{ thread: string } | { error: string }> {
  const marker = `(docket:${key})`;
  const found = readT3(ctx.paths.t3Db, (db) => startedWith(db, title.slice(0, 120), since - 5, marker));
  if (found) return { thread: found };
  return startChat(ctx, project, title, `${message}\n\n${marker}`, fast, tree);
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
  last: string; // the status of its own run that ended last, or that started last while it goes ('' : none)
  ended: number; // when that run ended (epoch s, 0: none or not yet)
  restarted: number; // when the running T3 server started (epoch s, 0: unknown)
}

// When the running T3 server started, from its runtime file (epoch s, 0 when it says none).
export function serverStarted(ctx: Ctx): number {
  const runtime = readJsonLoose(join(ctx.paths.t3Home, 'userdata', 'server-runtime.json'));
  return isRecord(runtime) ? epoch(runtime['startedAt']) : 0;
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
      .select({ status: Run.status, ended: Run.completedAt })
      .from(Run)
      .where(eq(Run.threadId, threadId))
      .orderBy(desc(sql`coalesce(${Run.completedAt}, ${Run.requestedAt})`), desc(Run.requestedAt))
      .limit(1)
      .get();
    return { going, last: last?.status ?? '', ended: epoch(last?.ended), restarted: serverStarted(ctx) };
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

// What one of the hub's phone-ping polls reads of T3's database, for the host agent, whose T3 data the hub may not
// mount; a missing database fails the poll, which the hub asks again.
export function watched(ctx: Ctx, ask: WatchAsk): Watched {
  return readT3(ctx.paths.t3Db, (db) => watch(db, ask));
}

// T3's own MCP tools, for what `t3 thread` can't do.
export interface Tools {
  call(name: string, args: Json): Promise<unknown>;
}

// Runs work on a 5-minute T3 bearer token (reading and operating chats only), revoked straight after. T3 takes an
// `mcp-client` token only on /mcp, and any other only off it.
async function withToken<T>(ctx: Ctx, label: string, subject: string, work: (token: string) => Promise<T>): Promise<T> {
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
      '--scope',
      'orchestration:read',
      '--scope',
      'orchestration:operate',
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

// --- a watch's check chats -------------------------------------------------------------------------------------------
// Each runs in T3's approval-required mode: Claude in its default permission mode, Codex untrusted in a read-only
// sandbox, so every tool that isn't plainly read-only waits on an answer, which the watch gives (watch/engine.ts gate).

export const APPROVAL_REQUIRED = 'approval-required';

// A new check chat on T3's quick model at low effort (the default model when there is none): its first turn is
// `primer` (only the watch's own words, no data), waited for, then the chat is held to approval-required mode.
export async function startCheckChat(
  ctx: Ctx,
  project: string,
  title: string,
  primer: string,
): Promise<{ thread: string; model: string } | { error: string }> {
  const model = str((fastModel(ctx) ?? defaultSelection(ctx))?.['model']);
  const args = ['start', '--json', '--title', title.slice(0, 120), ...fastArgs(ctx), '--wait', project, '-'];
  const r = await thread(ctx, args, primer);
  const tid = str(r.out['threadId']);
  if (!tid) return { error: (str(r.out['error']) || r.stderr || 'T3 did not start it').slice(0, 300) };
  await holdApproval(ctx, tid);
  return { thread: tid, model };
}

export async function holdApproval(ctx: Ctx, threadId: string): Promise<void> {
  await orchestrate(ctx, 'watch check mode', {
    type: 'thread.runtime-mode.set',
    threadId,
    runtimeMode: APPROVAL_REQUIRED,
  });
}

// The chat's runtime mode as T3 keeps it ('' when T3 shows no such chat).
export function runtimeModeOf(ctx: Ctx, threadId: string): string {
  const row = readT3(ctx.paths.t3Db, (db) =>
    db.select({ mode: Thread.runtimeMode }).from(Thread).where(eq(Thread.threadId, threadId)).get(),
  );
  return row?.mode ?? '';
}

// One check turn: the message with T3 holding its answer to `schema`; the run it started, or why not.
export async function askCheck(
  ctx: Ctx,
  threadId: string,
  message: string,
  schema: Json,
): Promise<{ runId: string } | { error: string }> {
  const file = join(ctx.paths.state, 'check-schema.json');
  mkdirSync(ctx.paths.state, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(schema), { mode: 0o600 });
  const r = await thread(ctx, ['send', '--json', '--output-schema', file, threadId, '-'], message);
  const runId = str(r.out['runId']);
  if (r.ok && runId) return { runId };
  return { error: (str(r.out['error']) || str(r.out['raw']) || r.stderr || 'T3 did not take it').slice(0, 300) };
}

export function runStatus(ctx: Ctx, runId: string): string {
  const row = readT3(ctx.paths.t3Db, (db) =>
    db.select({ status: Run.status }).from(Run).where(eq(Run.runId, runId)).get(),
  );
  return row?.status ?? '';
}

export interface Pending {
  requestId: string;
  kind: string; // command | file-read | file-change | mcp-elicitation | permission
  tool: string; // the tool it is for ("mcp__sentry__search_issues", "Bash"), '' when T3 doesn't show it
}

// The approvals the chat waits on, each with the tool it is for (Claude's request id carries its tool call's id).
export function pendingRequests(ctx: Ctx, threadId: string): Pending[] {
  return readT3(ctx.paths.t3Db, (db) => {
    const asks = db
      .select({ id: Request.runtimeRequestId, kind: Request.kind })
      .from(Request)
      .where(and(eq(Request.threadId, threadId), eq(Request.status, 'pending')))
      .all();
    return asks.map((a) => {
      const call = /native-request:([\w-]+?):/.exec(a.id)?.[1] ?? '';
      const item = call
        ? db
            .select({ payload: TurnItem.payload })
            .from(TurnItem)
            .where(and(eq(TurnItem.threadId, threadId), like(TurnItem.turnItemId, `%:native-item:${call}`)))
            .get()
        : undefined;
      return { requestId: a.id, kind: a.kind ?? '', tool: str(item?.payload['toolName']) };
    });
  });
}

export async function respond(
  ctx: Ctx,
  threadId: string,
  requestId: string,
  decision: 'accept' | 'decline',
): Promise<void> {
  await orchestrate(ctx, 'watch check gate', { type: 'runtime-request.respond', threadId, requestId, decision });
}

// The answer the run handed back through T3's submit tool (already held to the schema by T3); undefined when none.
export function submitted(ctx: Ctx, runId: string): unknown {
  const items = readT3(ctx.paths.t3Db, (db) =>
    db
      .select({ payload: TurnItem.payload })
      .from(TurnItem)
      .where(and(eq(TurnItem.runId, runId), eq(TurnItem.type, 'dynamic_tool'), eq(TurnItem.status, 'completed')))
      .orderBy(desc(TurnItem.ordinal))
      .all(),
  );
  const item = items.find((i) => str(i.payload['toolName']).endsWith('t3_submit_output'));
  const input = isRecord(item?.payload['input']) ? item.payload['input'] : {};
  try {
    return typeof input['json'] === 'string' ? (JSON.parse(input['json']) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

// Whether T3 compacted the chat's context (it grew past what the model holds).
export function compacted(ctx: Ctx, threadId: string): boolean {
  const row = readT3(ctx.paths.t3Db, (db) =>
    db
      .select({ id: TurnItem.turnItemId })
      .from(TurnItem)
      .where(and(eq(TurnItem.threadId, threadId), eq(TurnItem.type, 'compaction')))
      .limit(1)
      .get(),
  );
  return row !== undefined;
}

// A chat out of the owner's way in T3: settled, still there to read.
export async function settle(ctx: Ctx, threadId: string): Promise<void> {
  await orchestrate(ctx, 'watch check settle', { type: 'thread.settle', threadId });
}

// The strongest model on the default model's provider: the first of its current models in T3's model manifest (it
// lists them strongest first), else the default model itself.
export function strongestModel(ctx: Ctx): Json | undefined {
  const def = defaultSelection(ctx);
  const instance = str(def?.['instanceId']);
  if (!instance) return def;
  const manifest = readJsonLoose(join(ctx.paths.t3Home, 'userdata', 'model-manifest.json'));
  const current = isRecord(manifest) && isRecord(manifest['manifest']) ? manifest['manifest']['currentModels'] : {};
  const list = isRecord(current) ? current[driverOf(ctx, instance)] : undefined;
  const top = Array.isArray(list) ? str(list[0]) : '';
  return top ? { instanceId: instance, model: top } : def;
}

// The model the chat's turns run on now, as T3 keeps it ('' when T3 shows none).
export function chatModel(ctx: Ctx, threadId: string): string {
  const row = readT3(ctx.paths.t3Db, (db) =>
    db.select({ payload: Thread.payload }).from(Thread).where(eq(Thread.threadId, threadId)).get(),
  );
  const selection = row?.payload['modelSelection'];
  return isRecord(selection) ? str(selection['model']) : '';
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
