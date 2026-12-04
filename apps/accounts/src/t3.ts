// The agent's T3: its CLI for starting chats and sending to them, its own MCP tools (with a short-lived token) for
// what the CLI can't do (answer a question, interrupt, change a chat's model, archive), and its database read-only for
// whether a chat still runs.
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { newestOwnerChat, Run, SETTLED, readT3 } from '@agentlab/t3db';
import { and, eq, notInArray } from 'drizzle-orm';
import type { Ctx } from './ctx.ts';
import { isRecord, readJsonLoose, readText, str } from './files.ts';

const LOW_EFFORT: Record<string, string> = { claudeAgent: 'effort=low', codex: 'reasoningEffort=low' }; // by driver
const SONNET = 'claude-sonnet-5-5'; // a companion's standard model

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

// Runs work with T3's tools on a token revoked straight after.
export async function withTools<T>(ctx: Ctx, label: string, work: (t3: Tools) => Promise<T>): Promise<T> {
  const bin = binary(ctx.paths.t3Home);
  const issued = await ctx.sh.exec(
    [bin, 'auth', 'session', 'issue', '--json', '--ttl', '5m', '--label', label, '--subject', 'mcp-client'].concat([
      '--scope',
      'orchestration:read',
      '--scope',
      'orchestration:operate',
    ]),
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
    if (session)
      await ctx.sh.exec([bin, 'auth', 'session', 'revoke', session], { cwd: ctx.env.workspace, timeoutMs: 30_000 });
  }
}

// Answers every question the chat waits on with message; false when it waits on none.
export function answer(ctx: Ctx, threadId: string, message: string): Promise<boolean> {
  return withTools(ctx, 'companion answer', async (t3) => {
    const listed = await t3.call('t3_pending_request_list', { threadId });
    const pending = isRecord(listed) && Array.isArray(listed['requestIds']) ? listed['requestIds'].map(str) : [];
    if (!pending.length) return false;
    for (const requestId of pending) {
      const read = await t3.call('t3_pending_request_read', { threadId, requestId });
      const questions = isRecord(read) && Array.isArray(read['questions']) ? read['questions'].filter(isRecord) : [];
      const answers: Record<string, string> = {};
      for (const q of questions) answers[str(q['id'])] = message;
      if (!questions.length) answers['0'] = message;
      await t3.call('t3_pending_request_respond', { threadId, requestId, answers });
    }
    return true;
  });
}

export async function interrupt(ctx: Ctx, threadId: string): Promise<void> {
  await withTools(ctx, 'companion stop', (t3) => t3.call('t3_thread_interrupt', { threadId }));
}

// The chat's next turn runs on this model (T3 modelSelection), with the same conversation.
export async function configure(ctx: Ctx, threadId: string, modelSelection: Json): Promise<void> {
  await withTools(ctx, 'companion model', (t3) => t3.call('t3_thread_configure', { threadId, modelSelection }));
}

// A finished chat, out of the way in T3's thread list.
export async function archive(ctx: Ctx, threadId: string): Promise<void> {
  await withTools(ctx, 'companion archive', (t3) => t3.call('t3_thread_organize', { threadId, action: 'archive' }));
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
