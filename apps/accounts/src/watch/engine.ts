// The watch's steps, each run by a job on the agent's `watch` queue (jobs.ts): start, the exploration chat (the PR's
// claims and the monitors) and its validation, the release poll, the baseline, the ticks, a wake's triage, the fix and
// the owner's merge, the window's end with the claims' verdict and a look into those not confirmed, and each
// connector's sign-in. Every change of state is an event to a machine (store.ts); the model runs only in the
// exploration, when a claim fails or something new rises, and when a claim isn't confirmed. Code calls a tool only when
// its server marks it read-only or the owner approved it, and never one marked destructive (mcp.ts trustOf).
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { getDomain } from 'tldts';
import type { ActInput, Called, ClaimKind, NoticeButton } from '@agentlab/contracts/watch';
import { repoFolder } from '@agentlab/docket';
import { refuse } from '@agentlab/contracts/fastify';
import { buttonOf } from '@agentlab/contracts/approval';
import * as connectors from '../connectors.ts';
import type { Ctx } from '../ctx.ts';
import { handovers, watchClaims, watches, watchHits, watchMonitors, watchPoints } from '../db/index.ts';
import type { Chats } from '../docket/chats.ts';
import { handoverOver, moveHandover } from '../docket/handover-machine.ts';
import type { Workspace } from '../docket/repos.ts';
import { going, pause } from '../docket/stopping.ts';
import { approvalRefused, CHANGED, signedApproval } from './approval.ts';
import { freshClaim } from './claim-machine.ts';
import { brokeBy, decide, verdictOf } from './claims.ts';
import { freshMonitor, monitorLive } from './monitor-machine.ts';
import { argsFit, McpError, specOf, trustOf, type Mcp, type Tool } from './mcp.ts';
import * as prompts from './prompts.ts';
import { readAnswer, ReadError } from './read.ts';
import { prDiff, prInfo, prRef, releaseSeen, SignalRefused, type Gh, type PrInfo } from './release.ts';
import { baselineOf, judge, NO_BASELINE, tickEveryMs, tickWindow, usualAt, usualOverall } from './rules.ts';
import { signinUsable, type SigninState } from './signin-machine.ts';
import {
  absolute,
  askKey,
  asksSeen,
  fill,
  FixHandover,
  Handover,
  Investigation,
  Triage,
  windowed,
  type Ask,
  type Monitor,
  type RepoConfig,
  type Window,
} from './spec.ts';
import * as store from './store.ts';
import { freshWatch, LIMITS, watchOver, type WatchState } from './watch-machine.ts';

export const WATCH = 'watch';
export const MAX_ACTIVE = 5;
export const AGE_S = 7 * 86400; // never released in a week: expired
export const CAPS = { exploreS: 15 * 60, wakeS: 10 * 60, fixS: 45 * 60 }; // a chat past its cap is stopped
export const REFRESH_AHEAD_S = 600; // a sign-in this close to expiry is renewed
export const REFRESH_STUCK_S = 600; // a renewal not back after this long lapsed (a crash mid-way)
export const BASELINE_HOURS = 12; // hours of the window the baseline reads; later hours use the last one
export const UNDO_MS = 6000; // the owner's Merge waits this long for an Undo
const PICKUP_S = 300; // the companion looks for hand-overs every minute
const REVIEW_WAIT_S = 3 * 3600;
export const REVIEW_POLL_MS = 60_000; // a fix's review is looked for this often, each look a job of its own
const TICKING = new Set<WatchState>(['watching', 'hit', 'fixing']);

export type JobName =
  | 'watch-explore'
  | 'watch-validate'
  | 'watch-release'
  | 'watch-baseline'
  | 'watch-tick'
  | 'watch-wake'
  | 'watch-fix'
  | 'watch-review'
  | 'watch-merge'
  | 'watch-end'
  | 'watch-investigate'
  | 'watch-signin';

// The queue as the steps use it (jobs.ts puts BullMQ behind it; job ids make a step sent twice one job).
export interface WatchJobs {
  // fresh: a finished or failed job of that id is cleared first, so the step runs again (one still running stays one)
  add(
    name: JobName,
    data: Record<string, unknown>,
    opts?: { id?: string; delayMs?: number; fresh?: boolean },
  ): Promise<void>;
  cancel(id: string): Promise<void>; // a waiting (delayed) job taken back
  every(key: string, everyMs: number, name: JobName, data: Record<string, unknown>): Promise<void>;
  unschedule(key: string): Promise<void>;
  next(key: string): Promise<number | null>; // epoch ms of its next run
}

export interface WatchDeps extends store.Store {
  chats: Chats;
  mcp: Mcp;
  gh: Gh;
  jobs: WatchJobs;
  workspace: Workspace;
  hasBot: () => boolean;
  pausedUntil: () => Promise<number | undefined>; // a usage limit holds the model until then
  pollMs: number;
  stopped: AbortSignal; // the service stops: a step waiting on its chat lets go (ReleasedError) and reads nothing more
}

export type Checkpoint = (patch: Record<string, unknown>) => Promise<void>;

// A step that must wait (a usage limit): the job goes back to the queue until then.
export class Later extends Error {
  readonly untilMs: number;
  constructor(untilMs: number) {
    super('waiting out the usage limit');
    this.untilMs = untilMs;
  }
}

const safeId = (s: string) => s.replace(/[^\w.-]/g, '-');

export function folder(d: store.Store, id: string): string {
  return join(d.ctx.paths.handoff, `watch-${safeId(id)}`);
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function why(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

// The agent's watch cards on the hub, which chat notices point at for what they never carry; '' with no hub domain.
export function hubOf(ctx: Ctx): string {
  return ctx.env.hubDomain ? `https://${ctx.env.hubDomain}/agents/${ctx.env.agentId}#watches` : '';
}

// A PR's link built from its repository and number, never taken from a hand-over.
const prLink = (pr: { repo: string; number: number }) => `https://github.com/${pr.repo}/pull/${pr.number}`;

function must(d: store.Store, id: string): store.WatchRow {
  const row = store.watchRow(d, id);
  if (!row) throw new Error(`no watch ${id}`);
  return row;
}

const stagesOf = (pr: PrInfo) => ({
  openedAt: pr.openedAt,
  mergedAt: pr.mergedAt,
  review: pr.review,
  checks: pr.checks,
});

// --- starting --------------------------------------------------------------------------------------------------------

export interface StartIn {
  pr: string;
  hours?: number | undefined;
  called?: Called | undefined;
  by: string;
}

export async function start(d: WatchDeps, input: StartIn) {
  const ref = prRef(input.pr);
  if (!ref) throw refuse(400, 'Give a pull request link, or owner/repo#123.');
  const going = store
    .allWatches(d, 200)
    .find((w) => w.repo === ref.repo && w.number === ref.number && !watchOver(w.state));
  if (going) return { id: going.id, ...ref, hours: going.context.hours, again: true };
  if (store.allWatches(d, 200).filter((w) => !watchOver(w.state)).length >= MAX_ACTIVE)
    throw refuse(409, `${MAX_ACTIVE} watches are already going: stop one first.`);
  const pr = await prInfo(d.gh, ref.repo, ref.number).catch((error: unknown) => {
    throw refuse(502, why(error));
  });
  if (pr.state === 'CLOSED') throw refuse(409, `${ref.repo}#${ref.number} was closed without merging.`);
  const config = store.repoConfig(d, ref.repo);
  const hours = input.hours ?? config?.hours ?? 4;
  const id = safeId(`${ref.repo.replace('/', '-')}-${ref.number}-${Math.round(d.ctx.now()).toString(36)}`);
  const fresh = freshWatch(hours);
  const now = d.ctx.now();
  d.db
    .insert(watches)
    .values({
      id,
      repo: ref.repo,
      number: ref.number,
      title: pr.title,
      url: pr.url,
      pr: stagesOf(pr),
      called: input.called ?? null,
      by: input.by || 'the owner',
      state: 'mapping',
      context: fresh.context,
      config: config ?? null,
      created: now,
      updated: now,
    })
    .run();
  store.log(d, id, input.by || 'the owner', `started a ${hours} h watch`);
  if (pr.state === 'MERGED') store.move(d, id, { type: 'merged', sha: pr.mergeSha });
  store.notify(d, id, 'started', prompts.say.started(must(d, id), hours));
  await d.jobs.add('watch-explore', { watchId: id }, { id: `explore-${id}-0` });
  await schedule(d, id);
  return { id, ...ref, hours, again: false };
}

// --- the exploration -------------------------------------------------------------------------------------------------

export function connectorList(ctx: Ctx): { name: string; what: string }[] {
  const all = connectors.servers(ctx);
  return Object.keys(connectors.load(ctx))
    .filter((name) => specOf(ctx, name) !== undefined)
    .map((name) => ({ name, what: all[name]?.what ?? '' }));
}

async function projectOf(d: WatchDeps, repo: string): Promise<string> {
  const folder = repoFolder(repo, await d.workspace.repos());
  return folder ? join(d.ctx.env.workspace, folder) : d.ctx.env.workspace;
}

const STOPPED = Symbol('the owner stopped the watch');

// Waits for the chat to end and hands back its file: after one reminder when it is missing, undefined when still not
// there; 'late' when the chat ran past its cap (it is stopped); STOPPED once the owner stopped the watch (a look into
// a claim runs after the window ends, so only a Stop ends a step).
async function awaitFile(
  d: WatchDeps,
  thread: string,
  path: string,
  o: { watchId: string; since: number; capS: number; reminded: boolean; checkpoint: Checkpoint; what: string },
): Promise<unknown> {
  let reminded = o.reminded;
  for (;;) {
    going(d.stopped);
    if ((store.watchRow(d, o.watchId)?.state ?? 'stopped') === 'stopped') return STOPPED;
    if (await d.chats.running(thread)) {
      if (d.ctx.now() - o.since > o.capS) {
        await d.chats.stop(thread).catch(() => undefined);
        return 'late';
      }
      await pause(d.stopped, d.pollMs);
      continue;
    }
    if (existsSync(path)) return readJson(path) ?? { unreadable: true };
    if (reminded) return undefined;
    await d.chats.send(thread, `The watch is waiting for ${path} (${o.what}). Write it now, then end your turn.`);
    reminded = true;
    await o.checkpoint({ reminded: true });
    await pause(d.stopped, d.pollMs);
  }
}

export const BUSY_WAIT_S = 60;

// A step never talks over another: while the watch's chat is in a turn (a wake, a fix, a look, or the owner), it waits.
async function whenFree(d: WatchDeps, thread: string): Promise<void> {
  if (thread && (await d.chats.running(thread))) throw new Later((d.ctx.now() + BUSY_WAIT_S) * 1000);
}

// The watch's chat given a message: the one it has, else a new one in the repository's checkout; its thread, or why not.
async function tell(d: WatchDeps, w: store.WatchRow, prompt: string): Promise<{ thread: string } | { error: string }> {
  await whenFree(d, w.thread);
  if (w.thread && (await d.chats.send(w.thread, prompt))) return { thread: w.thread };
  const started = await d.chats.start(await projectOf(d, w.repo), `Watch #${w.number}: ${w.title}`, prompt, 'standard');
  if ('error' in started) return started;
  store.patchWatch(d, w.id, { thread: started.thread });
  return started;
}

export async function explore(
  d: WatchDeps,
  data: { watchId: string; sent?: boolean; reminded?: boolean; since?: number },
  checkpoint: Checkpoint,
): Promise<void> {
  const w = must(d, data.watchId);
  if (w.state !== 'mapping') return;
  const file = join(folder(d, w.id), 'watch.json');
  let thread = w.thread;
  let since = data.since ?? d.ctx.now();
  if (!data.sent) {
    mkdirSync(folder(d, w.id), { recursive: true, mode: 0o700 });
    rmSync(file, { force: true });
    const pr = await prInfo(d.gh, w.repo, w.number).catch(() => undefined);
    const body = await prBody(d.gh, w.repo, w.number);
    const prompt = prompts.explorePrompt({
      watch: w,
      body,
      diff: await prDiff(d.gh, w.repo, w.number),
      files: pr?.files ?? [],
      config: w.config ?? undefined,
      connectors: connectorList(d.ctx),
      handover: file,
    });
    const told = await tell(d, w, prompt);
    if ('error' in told) {
      store.move(d, w.id, { type: 'failed', detail: `Could not start the exploration chat: ${told.error}` });
      store.notify(d, w.id, 'needs', prompts.say.error(must(d, w.id), hubOf(d.ctx)));
      return;
    }
    thread = told.thread;
    since = d.ctx.now();
    await checkpoint({ sent: true, since });
  }
  await handOver(d, w.id, thread, file, { since, reminded: Boolean(data.reminded), checkpoint });
}

// The PR's description and its linked issues' text, for the claims (data, quoted to the chat).
async function prBody(gh: Gh, repo: string, number: number): Promise<string> {
  const r = await gh(['pr', 'view', String(number), '-R', repo, '--json', 'body,closingIssuesReferences']);
  if (r.code) return '';
  const got = JSON.parse(r.out) as { body?: unknown; closingIssuesReferences?: unknown };
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const issues = Array.isArray(got.closingIssuesReferences) ? (got.closingIssuesReferences as unknown[]) : [];
  const linked = issues
    .map((i) => {
      const x = i as { number?: unknown; title?: unknown; body?: unknown };
      const n = typeof x.number === 'number' ? x.number : 0;
      return `Linked issue #${n}: ${text(x.title)}\n${text(x.body).slice(0, 3000)}`;
    })
    .join('\n\n');
  return `${text(got.body).slice(0, 8000)}${linked ? `\n\n${linked}` : ''}`;
}

// The exploration's hand-over: its claims and monitors stored for validation, or why it can't watch.
async function handOver(
  d: WatchDeps,
  id: string,
  thread: string,
  file: string,
  o: { since: number; reminded: boolean; checkpoint: Checkpoint },
): Promise<void> {
  const got = await awaitFile(d, thread, file, {
    ...o,
    watchId: id,
    capS: CAPS.exploreS,
    what: 'the claims and monitors',
  });
  if (got === STOPPED || must(d, id).state !== 'mapping') return; // stopped meanwhile
  if (got === 'late' || got === undefined) {
    const detail =
      got === 'late'
        ? 'the exploration ran past 15 minutes and was stopped'
        : 'the exploration ended without handing over its monitors';
    store.move(d, id, { type: 'failed', detail });
    store.notify(d, id, 'needs', prompts.say.error(must(d, id), hubOf(d.ctx)));
    return;
  }
  const parsed = Handover.safeParse(got);
  if (!parsed.success) {
    if (!o.reminded) {
      rmSync(file, { force: true });
      await d.chats.send(
        thread,
        `${file} did not parse: ${parsed.error.message.slice(0, 1500)}\nFix it and write it again, then end your turn.`,
      );
      await o.checkpoint({ reminded: true });
      return handOver(d, id, thread, file, { ...o, reminded: true });
    }
    store.move(d, id, { type: 'failed', detail: 'the exploration handed over monitors that do not parse' });
    return;
  }
  const h = parsed.data;
  const w = must(d, id);
  // the signal that worked for this repository stays; the exploration proposes one only when there is none
  const config: RepoConfig | null =
    w.config ?? (h.release ? { release: h.release, hours: w.context.hours, learned: '' } : null);
  store.patchWatch(d, id, {
    noSignal: h.no_signal,
    config: config ? { ...config, learned: h.learned || config.learned } : null,
  });
  if (!h.monitors.length) {
    const detail = h.cannot_see || 'no connected tool shows this service in production';
    store.move(d, id, { type: 'no_signal', detail });
    store.notify(d, id, 'needs', prompts.say.noSignal(must(d, id)));
    return;
  }
  d.db.delete(watchMonitors).where(eq(watchMonitors.watchId, id)).run();
  d.db.delete(watchClaims).where(eq(watchClaims.watchId, id)).run();
  const fresh = freshMonitor();
  for (const m of h.monitors) {
    d.db
      .insert(watchMonitors)
      .values({ id: `${id}/${m.id}`, watchId: id, spec: m, state: 'proposed', context: fresh.context })
      .run();
  }
  const claim = freshClaim();
  for (const c of h.claims) {
    d.db
      .insert(watchClaims)
      .values({ id: `${id}/${c.id}`, watchId: id, spec: c, state: 'proposed', context: claim.context })
      .run();
  }
  for (const row of store.claimsOf(d, id)) {
    const measured = h.monitors.some((m) => m.claim === row.spec.id);
    if (row.spec.cannot_observe || !measured)
      store.moveClaimRow(d, row, {
        type: 'unobservable',
        why: row.spec.cannot_observe || 'can’t be checked from production logs',
      });
  }
  store.move(d, id, { type: 'mapped' });
  await d.jobs.add('watch-validate', { watchId: id }, { id: `validate-${id}-${Date.now()}` });
}

// --- validation ------------------------------------------------------------------------------------------------------

type Tried = { failed: string } | { asks: Ask } | { ok: true };

async function toolOf(
  d: WatchDeps,
  server: string,
  tool: string,
  tools: Map<string, Tool[]>,
): Promise<Tool | undefined> {
  let list = tools.get(server);
  if (!list) {
    list = await d.mcp.tools(server);
    tools.set(server, list);
  }
  return list.find((t) => t.name === tool);
}

// What a claim of each kind reads: a performance claim one value (a p95), a fix claim its error counted, a feature
// claim its uses and its errors counted; '' when the monitor reads that, else what it should.
function readsWrong(kind: ClaimKind, m: Monitor): string {
  const counted = m.read.op !== 'value';
  if (kind === 'performance')
    return m.role === 'measure' && !counted
      ? ''
      : 'a performance claim reads one value: "role": "measure", "op": "value"';
  if (kind === 'fix')
    return m.role === 'measure' && counted ? '' : 'a fix claim counts its error: "role": "measure", "op": "count"';
  return m.role !== 'measure' && counted
    ? ''
    : 'a feature claim counts its uses and its errors: "role": "uses" or "errors", "op": "count"';
}

// One monitor checked: its window, its claim, its tool and arguments, whether code may call the tool, then a dry run.
async function tryMonitor(
  d: WatchDeps,
  repo: string,
  m: Monitor,
  claims: Map<string, ClaimKind>,
  tools: Map<string, Tool[]>,
): Promise<Tried> {
  if (!windowed(m.args))
    return { failed: `${m.id}: its arguments carry no time window ({{start}}, {{end}}, {{minutes}}, ...)` };
  const kind = m.claim ? claims.get(m.claim) : undefined;
  if (m.claim && !kind) return { failed: `${m.id}: it names no claim of this watch (${m.claim})` };
  const wrong = kind ? readsWrong(kind, m) : '';
  if (wrong) return { failed: `${m.id}: ${wrong}` };
  const compared = m.claim ? m.role === 'measure' : m.rule?.type !== 'absolute';
  if (compared && !absolute(m.args))
    return {
      failed: `${m.id}: it is compared with the usual, so its window must be {{start}}/{{end}} (code reads the same hours a day and a week before)`,
    };
  const tool = await toolOf(d, m.server, m.tool, tools);
  if (!tool) return { failed: `${m.id}: ${m.server} has no tool ${m.tool}` };
  const fit = argsFit(tool, m.args);
  if (fit) return { failed: `${m.id}: ${fit}` };
  const call: Ask = { server: m.server, tool: m.tool, args: m.args };
  const trust = trustOf(tool, store.approvedTool(d, repo, call));
  if (trust === 'refused')
    return { failed: `${m.id}: ${m.server} marks ${m.tool} as one that changes things; use a read-only tool` };
  if (trust === 'asks') return { asks: call };
  const now = d.ctx.now();
  try {
    readAnswer(
      await d.mcp.call(m.server, m.tool, fill(m.args, { from: now - 3600, to: now }) as Record<string, unknown>),
      m.read,
    );
  } catch (error) {
    if (error instanceof ReadError) return { failed: `${m.id}: ${error.message}` };
    throw error;
  }
  return { ok: true };
}

// A connected tool as the release signal: may code call it? '' yes, 'asks' not before the owner approves, else why not.
async function signalTrust(
  d: WatchDeps,
  repo: string,
  config: RepoConfig | null,
  tools: Map<string, Tool[]>,
): Promise<string> {
  const s = config?.release;
  if (s?.kind !== 'mcp') return '';
  const tool = await toolOf(d, s.server, s.tool, tools).catch(() => undefined);
  if (!tool) return `the release signal: ${s.server} has no tool ${s.tool}`;
  const call = { server: s.server, tool: s.tool, args: s.args };
  const trust = trustOf(tool, store.approvedTool(d, repo, call)); // never 'approved' when marked destructive
  if (trust === 'refused') return `the release signal: ${s.server} marks ${s.tool} as one that changes things`;
  return trust === 'asks' ? 'asks' : '';
}

export async function validate(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = must(d, data.watchId);
  if (w.state !== 'validating') return;
  const tools = new Map<string, Tool[]>();
  const claims = new Map(store.claimsOf(d, w.id).map((c) => [c.spec.id, c.spec.kind]));
  const failures: string[] = [];
  const asks = new Map<string, Ask>(); // by askKey: each exact call once
  let repairable = 0; // failures the chat can fix (not a connector's sign-in)
  const blocked = new Map<string, McpError>();
  let usable = 0;
  for (const row of store.monitorsOf(d, w.id)) {
    if (row.state === 'armed') {
      usable += 1; // tried before the owner's approval was asked for
      continue;
    }
    if (row.state !== 'proposed' && row.state !== 'validating') continue;
    if (row.state === 'proposed') store.moveMonitorRow(d, row, { type: 'validate' });
    const fresh = { ...row, state: 'validating' as const };
    const m = row.spec;
    let tried: Tried;
    const held = blocked.get(m.server);
    if (held) tried = { failed: `${m.id}: ${held.message}` };
    else {
      try {
        tried = await tryMonitor(d, w.repo, m, claims, tools);
        if ('failed' in tried) repairable += 1;
      } catch (error) {
        const e = error instanceof McpError ? error : new McpError('down', why(error));
        if (e.kind !== 'down') blocked.set(m.server, e);
        else repairable += 1;
        tried = { failed: `${m.id}: ${e.message}` };
      }
    }
    if ('failed' in tried) {
      store.moveMonitorRow(d, fresh, { type: 'invalid', why: tried.failed });
      failures.push(tried.failed);
    } else if ('asks' in tried) {
      asks.set(askKey(w.repo, tried.asks), tried.asks); // left validating: tried once the owner approves the call
      usable += 1;
    } else {
      store.moveMonitorRow(d, fresh, { type: 'valid' });
      usable += 1;
    }
  }
  const signal = await signalTrust(d, w.repo, w.config, tools);
  if (signal && signal !== 'asks') {
    failures.push(signal);
    repairable += 1;
  }
  if (repairable && w.thread && store.snapshotOf(must(d, w.id)).can({ type: 'repair' })) {
    const file = join(folder(d, w.id), 'watch.json');
    rmSync(file, { force: true });
    if (await d.chats.send(w.thread, prompts.repairPrompt(failures, file))) {
      store.move(d, w.id, { type: 'repair' });
      await d.jobs.add(
        'watch-explore',
        { watchId: w.id, sent: true, since: d.ctx.now() },
        { id: `explore-${w.id}-repair` },
      );
      return;
    }
  }
  // a release signal still refused after the repair round is dropped, and the watch follows GitHub deployments
  if (signal && signal !== 'asks' && w.config) {
    const release = { kind: 'github-deployment' as const, environment: 'production' };
    store.patchWatch(d, w.id, { config: { ...w.config, release } });
    store.log(d, w.id, 'agentlab', `${signal}: following GitHub deployments to production instead`);
  }
  if (!usable) {
    const [server, e] = [...blocked.entries()][0] ?? [];
    if (server && e?.kind === 'auth') {
      store.move(d, w.id, { type: 'signin_lost', server, detail: e.message });
      store.notify(d, w.id, 'needs', prompts.say.signin(must(d, w.id), server));
    } else if (server && e?.kind === 'not_connected') {
      store.move(d, w.id, { type: 'not_connected', server, detail: e.message });
      store.notify(d, w.id, 'needs', prompts.say.connect(must(d, w.id), server));
    } else {
      store.move(d, w.id, { type: 'no_signal', detail: `No monitor worked: ${failures.join('; ')}`.slice(0, 500) });
      store.notify(d, w.id, 'needs', prompts.say.noSignal(must(d, w.id)));
    }
    await schedule(d, w.id);
    return;
  }
  // a claim none of whose monitors works can't be checked
  const working = new Set(
    store
      .monitorsOf(d, w.id)
      .filter((m) => m.state !== 'disabled')
      .map((m) => m.spec.claim),
  );
  for (const c of store.claimsOf(d, w.id)) {
    if (c.state === 'proposed' && !working.has(c.spec.id))
      store.moveClaimRow(d, c, { type: 'unobservable', why: 'its monitors didn’t work with what’s connected' });
  }
  if (!w.config) {
    const release = { kind: 'github-deployment' as const, environment: 'production' };
    store.patchWatch(d, w.id, { config: { release, hours: w.context.hours, learned: '' } });
  }
  const s = w.config?.release;
  if (signal === 'asks' && s?.kind === 'mcp') {
    const call = { server: s.server, tool: s.tool, args: s.args };
    asks.set(askKey(w.repo, call), call);
  }
  // the owner's call started it: only a call that isn't read-only (it could change data) waits for their approval
  const confirm = asks.size > 0;
  store.patchWatch(d, w.id, { asks: [...asks.values()] });
  const after = must(d, w.id);
  if (!confirm && after.config) store.keepConfig(d, w.repo, after.config, 'its last watch');
  const state = store.move(d, w.id, { type: 'validated', confirm });
  const dropped = prompts.say.armed(must(d, w.id), usable, failures.length, hubOf(d.ctx));
  if (dropped) store.notify(d, w.id, 'started', dropped);
  if (state === 'needs_you') askConfirm(d, must(d, w.id));
  await afterMove(d, w.id);
}

// The confirm's card: the exact calls, and an Allow whose value carries their hash, so it approves only those.
function askConfirm(d: store.Store, w: store.WatchRow): void {
  store.notify(d, w.id, 'needs', prompts.say.confirm(w, hubOf(d.ctx)), [
    { action: 'confirm', label: 'Allow', hit: '', seen: asksSeen(w.repo, w.asks) },
    { action: 'stop', label: 'Stop watching', hit: '', seen: '' },
  ]);
}

// --- release ---------------------------------------------------------------------------------------------------------

export async function release(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = store.watchRow(d, data.watchId);
  if (!w || watchOver(w.state)) {
    if (w) await schedule(d, w.id);
    return;
  }
  const pr = await prInfo(d.gh, w.repo, w.number);
  store.patchWatch(d, w.id, { pr: stagesOf(pr), ...(pr.title && pr.title !== w.title ? { title: pr.title } : {}) });
  if (pr.state === 'CLOSED' && store.moveIf(d, w.id, { type: 'closed' })) {
    store.notify(d, w.id, 'summary', prompts.say.expired(must(d, w.id), 'it was closed without merging'));
    await schedule(d, w.id);
    return;
  }
  if (pr.state === 'MERGED' && !w.context.merged) store.moveIf(d, w.id, { type: 'merged', sha: pr.mergeSha });
  await followFixes(d, w.id);
  const now = must(d, w.id);
  // the release signal is polled once validation passed and nothing waits for the owner's approval
  const settled =
    now.state !== 'mapping' && now.state !== 'validating' && now.context.need?.kind !== 'confirm' ? now.config : null;
  if (now.context.merged && settled) {
    const released = now.context.releasedAt > 0;
    const seen = await releaseSeen(
      d.gh,
      d.mcp,
      w.repo,
      settled.release,
      now.context.mergeSha || pr.mergeSha,
      released,
      (server, tool) =>
        settled.release.kind === 'mcp' && store.approvedTool(d, w.repo, { server, tool, args: settled.release.args }),
    ).catch((error: unknown) => {
      if (!(error instanceof SignalRefused)) throw error;
      // a tool code may no longer call: this watch and the repository's next ones follow GitHub deployments
      const release = { kind: 'github-deployment' as const, environment: 'production' };
      const config = { ...settled, release };
      store.patchWatch(d, w.id, { config });
      if (store.repoConfig(d, w.repo)) store.keepConfig(d, w.repo, config, 'agentlab');
      store.log(d, w.id, 'agentlab', `the release signal: ${error.message}; following GitHub deployments instead`);
      return { kind: 'waiting' as const, saw: 'switched to GitHub deployments' };
    });
    if (seen.kind === 'released' && store.moveIf(d, w.id, { type: 'released', at: seen.at })) {
      store.log(d, w.id, 'agentlab', `in production: ${seen.label}`);
      store.notify(d, w.id, 'released', prompts.say.released(must(d, w.id)));
    } else if (seen.kind === 'rolled_back' && store.moveIf(d, w.id, { type: 'rolled_back', at: seen.at })) {
      store.notify(d, w.id, 'severe', prompts.say.rolledBack(must(d, w.id), seen.label));
    } else if (seen.kind === 'redeployed') store.moveIf(d, w.id, { type: 'redeployed' });
  }
  const after = must(d, w.id);
  if (!after.context.releasedAt && d.ctx.now() - after.created > AGE_S && store.moveIf(d, w.id, { type: 'aged' })) {
    store.notify(d, w.id, 'summary', prompts.say.expired(must(d, w.id), 'it was not released within 7 days'));
  }
  await afterMove(d, w.id);
}

// A fix the owner merged on GitHub ends its wait; one closed there unmerged is declined.
async function followFixes(d: WatchDeps, id: string): Promise<void> {
  for (const hit of store.hitsOf(d, id)) {
    if (hit.fixState !== 'waiting_owner' || !hit.fixContext?.pr) continue;
    const pr = await prInfo(d.gh, hit.fixContext.pr.repo, hit.fixContext.pr.number).catch(() => undefined);
    if (pr?.state === 'MERGED') {
      store.moveFixRow(d, hit.id, { type: 'merged' });
      store.moveIf(d, id, { type: 'fix_over' });
      store.log(d, id, 'the owner', `merged the fix ${pr.url} on GitHub`);
    } else if (pr?.state === 'CLOSED') {
      store.moveFixRow(d, hit.id, { type: 'decline', by: 'the owner on GitHub' });
      store.moveIf(d, id, { type: 'fix_over' });
      store.log(d, id, 'the owner', `closed the fix ${pr.url} on GitHub without merging`);
    }
  }
}

const baselineTaken = (d: store.Store, id: string) =>
  store.monitorsOf(d, id).every((m) => !monitorLive(m.state) || m.baseline !== null);

// After a move: a release just seen starts the baseline, and the window's end is set (or reached).
async function afterMove(d: WatchDeps, id: string): Promise<void> {
  const w = must(d, id);
  if (TICKING.has(w.state) && w.context.releasedAt && !baselineTaken(d, id)) {
    await d.jobs.add('watch-baseline', { watchId: id }, { id: `baseline-${id}-${Math.round(w.context.releasedAt)}` });
  }
  if (w.context.endsAt && !watchOver(w.state)) {
    const delayMs = (w.context.endsAt - d.ctx.now()) * 1000;
    if (delayMs <= 0) return end(d, { watchId: id });
    await d.jobs.add('watch-end', { watchId: id }, { id: `end-${id}-${Math.round(w.context.endsAt)}`, delayMs });
  }
  await schedule(d, id);
}

// The watch's job schedulers as its state needs them: the release poll and the ticks (once the baseline is there, and
// not while production runs a deploy without the PR or after the window). A watch just done gets its verdict.
export async function schedule(d: WatchDeps, id: string): Promise<void> {
  const w = must(d, id);
  const releaseKey = `release-${id}`;
  const tickKey = `tick-${id}`;
  if (watchOver(w.state)) {
    await d.jobs.unschedule(releaseKey);
    await d.jobs.unschedule(tickKey);
    for (const m of store.monitorsOf(d, id)) {
      if (m.state !== 'disabled') store.moveMonitorRow(d, m, { type: 'retire' });
    }
    // a fix still waiting (the owner never answered it) ends with its watch, its card no longer good
    for (const hit of store.hitsOf(d, id)) {
      if (!hit.fixState || !store.fixCan(hit, { type: 'stopped', why: '' })) continue;
      if (hit.fixState === 'merging') await d.jobs.cancel(mergeJob(hit.id));
      store.moveFixRow(d, hit.id, { type: 'stopped', why: `the watch ended: ${w.context.why}` });
    }
    if (w.state === 'done' && !w.summary) await finish(d, id);
    return;
  }
  const late = w.context.windowOver; // a fix waits on the owner after the window: only GitHub is followed
  const releaseEvery = late ? 10 : w.context.merged ? (w.context.releasedAt ? 5 : 2) : 10;
  await d.jobs.every(releaseKey, releaseEvery * 60_000, 'watch-release', { watchId: id });
  const ticking =
    TICKING.has(w.state) && w.context.releasedAt && !late && !w.context.rollbackAt && baselineTaken(d, id);
  if (ticking)
    await d.jobs.every(tickKey, tickEveryMs(w.context.releasedAt, d.ctx.now()), 'watch-tick', { watchId: id });
  else await d.jobs.unschedule(tickKey);
  await scheduleSignins(d);
}

// Each connector a running watch uses has its sign-in looked at every 5 minutes; one no watch uses any more, not.
async function scheduleSignins(d: WatchDeps): Promise<void> {
  const used = new Set(
    store
      .allWatches(d, 200)
      .filter((w) => !watchOver(w.state))
      .flatMap((w) => store.monitorsOf(d, w.id).map((m) => m.spec.server)),
  );
  for (const server of used) await d.jobs.every(`signin-${server}`, 5 * 60_000, 'watch-signin', { server });
  for (const row of store.signinRows(d)) if (!used.has(row.server)) await d.jobs.unschedule(`signin-${row.server}`);
}

// --- the baseline and the ticks --------------------------------------------------------------------------------------

// A monitor's tool its server no longer lets code call (now marked as changing things, or gone): the monitor is turned off.
export class ToolRefused extends Error {}

// One read of a monitor, its tool's marks looked at again first (tools: the server's list, read once per pass).
async function reading(d: WatchDeps, repo: string, m: Monitor, w: Window, tools: Map<string, Tool[]>) {
  const tool = await toolOf(d, m.server, m.tool, tools);
  const trust = tool
    ? trustOf(tool, store.approvedTool(d, repo, { server: m.server, tool: m.tool, args: m.args }))
    : '';
  if (!tool) throw new ToolRefused(`${m.server} has no tool ${m.tool} any more`);
  if (trust === 'refused') throw new ToolRefused(`${m.server} now marks ${m.tool} as one that changes things`);
  if (trust === 'asks') throw new ToolRefused(`${m.server} no longer marks ${m.tool} read-only`);
  return readAnswer(await d.mcp.call(m.server, m.tool, fill(m.args, w) as Record<string, unknown>), m.read);
}

function turnedOff(d: store.Store, row: store.MonitorRow, error: ToolRefused): void {
  store.moveMonitorRow(d, row, { type: 'mute', by: 'agentlab', why: error.message });
}

// The usual before release, hour by hour: each hour of the window, the same hour yesterday and a week earlier. A
// monitor whose reads fail is tried again by the job (its next try); out of tries, it runs on absolute rules only.
export async function baseline(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = must(d, data.watchId);
  const t0 = w.context.releasedAt;
  if (!t0 || watchOver(w.state)) return;
  const hours = Math.min(BASELINE_HOURS, Math.max(1, Math.ceil((w.context.endsAt - t0) / 3600)));
  const failed: string[] = [];
  const tools = new Map<string, Tool[]>();
  for (const row of store.monitorsOf(d, w.id)) {
    if (!monitorLive(row.state) || row.baseline) continue;
    const m = row.spec;
    let taken = NO_BASELINE; // a window that can't be placed in the past (feature uses and errors): nothing to compare
    if (absolute(m.args)) {
      try {
        const days: Record<string, number>[][] = [];
        for (const back of [86400, 7 * 86400]) {
          const day: Record<string, number>[] = [];
          for (let k = 0; k < hours; k++) {
            const from = t0 - back + k * 3600;
            day.push((await reading(d, w.repo, m, { from, to: from + 3600 }, tools)).groups);
          }
          days.push(day);
        }
        taken = baselineOf(days);
      } catch (error) {
        if (error instanceof ToolRefused) {
          turnedOff(d, row, error);
          continue;
        }
        store.moveMonitorRow(d, row, { type: 'missed', why: `baseline: ${why(error)}` });
        failed.push(`${m.id}: ${why(error)}`);
        continue;
      }
    }
    d.db
      .update(watchMonitors)
      .set({ baseline: taken, lastTick: Math.max(row.lastTick, t0) })
      .where(eq(watchMonitors.id, row.id))
      .run();
  }
  if (failed.length) throw new Error(`the usual could not be read for ${failed.join('; ')}`);
  armClaims(d, w.id);
  await schedule(d, w.id);
}

// The baseline is in: each claim still proposed starts watching, with its usual before release.
function armClaims(d: store.Store, id: string): void {
  const monitors = store.monitorsOf(d, id);
  for (const c of store.claimsOf(d, id)) {
    if (c.state !== 'proposed') continue;
    const m = monitors.find((x) => x.spec.claim === c.spec.id && x.spec.role === 'measure');
    const before = m?.baseline ? usualOverall(m.baseline, m.spec.read.op) : null;
    store.moveClaimRow(d, c, { type: 'arm', before: c.spec.kind === 'feature' ? null : before });
  }
}

function hitId(watchId: string, monitorId: string, group: string): string {
  return `${watchId}/${monitorId}/${Bun.hash(group).toString(36)}`;
}

export async function tick(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = must(d, data.watchId);
  if (!TICKING.has(w.state) || w.context.rollbackAt || w.context.windowOver) return;
  const now = d.ctx.now();
  const usable = new Map<string, SigninState>();
  const fresh: string[] = [];
  const tools = new Map<string, Tool[]>();
  for (const row of store.monitorsOf(d, w.id)) {
    if (!monitorLive(row.state)) continue;
    const m = row.spec;
    if (!usable.has(m.server)) usable.set(m.server, await checkSignin(d, m.server));
    const win = tickWindow(row.lastTick || w.context.releasedAt, now);
    const minutes = (win.to - win.from) / 60;
    const hour = Math.floor((win.from - w.context.releasedAt) / 3600);
    const point = { id: `${row.id}/${Math.round(win.to)}`, watchId: w.id, monitorId: m.id, from: win.from, to: win.to };
    const miss = (text: string) => {
      store.moveMonitorRow(d, row, { type: 'missed', why: text });
      d.db
        .insert(watchPoints)
        .values({ ...point, value: 0, usual: 0, verdict: 'missed', why: text })
        .onConflictDoNothing()
        .run();
    };
    if (!signinUsable(usable.get(m.server) ?? 'not_connected')) {
      miss(`${m.server} needs a sign-in`);
      continue;
    }
    let got;
    try {
      got = await reading(d, w.repo, m, win, tools);
    } catch (error) {
      if (error instanceof ToolRefused) {
        turnedOff(d, row, error);
        continue;
      }
      if (error instanceof McpError && error.kind === 'auth') await signinFailed(d, m.server, error.message);
      miss(why(error));
      continue;
    }
    const total = (vals: number[]) => (m.read.op === 'value' ? Math.max(0, ...vals) : vals.reduce((a, b) => a + b, 0));
    const scale = m.read.op === 'value' ? 1 : minutes / 60;
    const usualNow = row.baseline?.windows
      ? total(Object.keys(row.baseline.usual).map((g) => usualAt(row.baseline ?? NO_BASELINE, g, hour) * scale))
      : 0;
    // read again for each monitor: two monitors of one claim each add to its readings
    const claim = m.claim ? store.claimsOf(d, w.id).find((c) => c.spec.id === m.claim) : undefined;
    let firedHere = false;
    if (claim) {
      if (claim.state === 'watching' || claim.state === 'confirmed' || claim.state === 'failing') {
        const ev = {
          type: 'read' as const,
          role: m.role,
          op: m.read.op,
          groups: got.groups,
          samples: got.samples,
          minutes,
          link: got.link,
        };
        store.moveClaimRow(d, claim, ev);
      }
    } else if (m.rule) {
      for (const j of judge(m.rule, m.read.op, got.groups, minutes, row.baseline, hour).filter((x) => x.fired)) {
        firedHere = true;
        const id = hitId(w.id, m.id, j.group);
        const known = store.hitRow(d, id);
        if (known) {
          d.db
            .update(watchHits)
            .set({
              value: j.value,
              usual: j.usual,
              minutes,
              total: known.total + j.value,
              last: now,
              severe: known.severe || j.severe,
            })
            .where(eq(watchHits.id, id))
            .run();
          continue;
        }
        const added = d.db
          .insert(watchHits)
          .values({
            id,
            watchId: w.id,
            monitorId: m.id,
            isNew: j.isNew,
            group: j.group,
            title: j.group || m.title,
            value: j.value,
            usual: j.usual,
            minutes,
            total: j.value,
            severe: j.severe,
            link: got.link,
            evidence: got.rows,
            first: now,
            last: now,
          })
          .onConflictDoNothing()
          .run();
        if (added.changes) fresh.push(id); // a check run alongside the scheduled one may have added it first
      }
    }
    d.db
      .insert(watchPoints)
      .values({
        ...point,
        value: total(Object.values(got.groups)),
        usual: usualNow,
        samples: got.samples,
        verdict: firedHere ? 'fired' : 'quiet',
        why: '',
      })
      .onConflictDoNothing()
      .run();
    d.db.update(watchMonitors).set({ lastTick: win.to }).where(eq(watchMonitors.id, row.id)).run();
    store.moveMonitorRow(d, row, { type: firedHere ? 'fired' : 'quiet' });
  }
  fresh.push(...judgeClaims(d, w.id, false));
  for (const id of fresh) await fired(d, w.id, id);
  await schedule(d, w.id);
}

// Each claim's readings so far decided (`over`: the window ended); the hits of claims that just failed.
function judgeClaims(d: store.Store, watchId: string, over: boolean): string[] {
  const failed: string[] = [];
  const monitors = store.monitorsOf(d, watchId);
  for (const c of store.claimsOf(d, watchId)) {
    const event = decide(c.spec, c.state, c.context, over);
    if (!event) continue;
    store.moveClaimRow(d, c, event);
    const w = must(d, watchId);
    if (event.type === 'confirm') store.notify(d, watchId, 'claim', prompts.say.confirmed(w, c.spec.text));
    if (event.type !== 'fail' || over) continue;
    const m =
      monitors.find((x) => x.spec.claim === c.spec.id && x.spec.role === 'errors') ??
      monitors.find((x) => x.spec.claim === c.spec.id);
    const id = `${watchId}/claim/${c.spec.id}`;
    const added = d.db
      .insert(watchHits)
      .values({
        id,
        watchId,
        monitorId: m?.spec.id ?? '',
        claim: c.spec.id,
        isNew: c.spec.kind === 'feature',
        group: '',
        title: `${c.spec.text}: ${event.detail}`,
        value: 0,
        usual: 0,
        minutes: 0,
        total: 0,
        severe: false,
        link: c.context.link,
        first: d.ctx.now(),
        last: d.ctx.now(),
      })
      .onConflictDoNothing()
      .run();
    if (added.changes) failed.push(id);
  }
  return failed;
}

// What a chat app may show of a hit: the monitor's own title (or the claim's words), counts against the usual, and a
// link only when it is https on the connector's or GitHub's site; never the raw group a log answered.
function chatHit(d: store.Store, hit: store.HitRow): prompts.ChatHit {
  const m = store.monitorsOf(d, hit.watchId).find((x) => x.spec.id === hit.monitorId)?.spec;
  const claim = hit.claim ? store.claimsOf(d, hit.watchId).find((c) => c.spec.id === hit.claim)?.spec : undefined;
  return {
    title: claim ? claim.text : (m?.title ?? 'A monitor'),
    claim: Boolean(claim),
    value: hit.value,
    usual: hit.usual,
    minutes: hit.minutes,
    isNew: hit.isNew,
    link: m ? safeLink(d.ctx, m.server, hit.link) : '',
  };
}

// A host's registrable domain on the public suffix list ("logs.example.co.uk" -> "example.co.uk"), '' when it has none
// (an IP address, a bare suffix like "github.io" or "co.uk").
function domainOf(host: string): string {
  return getDomain(host, { allowPrivateDomains: true }) ?? '';
}

export function safeLink(ctx: Ctx, server: string, link: string): string {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  if (url.hostname === 'github.com') return url.toString();
  let own = '';
  try {
    own = domainOf(new URL(connectors.load(ctx)[server]?.url ?? '').hostname);
  } catch {
    own = '';
  }
  return own !== '' && domainOf(url.hostname) === own ? url.toString() : '';
}

// A new signature, or a claim that failed: a severe one is told at once; the first wakes the model while wakes are left,
// the others are reported with no model (and so is one that fired while the watch was held on the owner).
async function fired(d: WatchDeps, watchId: string, id: string): Promise<void> {
  const hit = store.hitRow(d, id);
  if (!hit) return;
  const w = must(d, watchId);
  const said = chatHit(d, hit);
  if (hit.severe) store.notify(d, watchId, 'severe', prompts.say.severe(w, said));
  else if (hit.claim) store.notify(d, watchId, 'claim', prompts.say.reported(w, said)); // a claim failing is always said
  const state = store.moveIf(d, watchId, { type: 'hit' });
  if (state === 'hit' && w.state === 'watching') {
    store.startFix(d, id);
    await d.jobs.add('watch-wake', { watchId, hitId: id }, { id: `wake-${safeId(id)}` });
  } else if (!hit.severe && !hit.claim) store.notify(d, watchId, 'hit', prompts.say.reported(w, said));
}

// --- a wake: triage, then the fix ------------------------------------------------------------------------------------

export async function wake(
  d: WatchDeps,
  data: { watchId: string; hitId: string; sent?: boolean; reminded?: boolean; since?: number },
  checkpoint: Checkpoint,
): Promise<void> {
  const w = must(d, data.watchId);
  const hit = store.hitRow(d, data.hitId);
  if (w.state !== 'hit' || hit?.fixState !== 'triage') return;
  const file = join(folder(d, w.id), `triage-${Bun.hash(hit.id).toString(36)}.json`);
  let thread = w.thread;
  let since = data.since ?? d.ctx.now();
  if (!data.sent) {
    const held = await d.pausedUntil();
    if (held && held > d.ctx.now()) throw new Later(held * 1000);
    mkdirSync(folder(d, w.id), { recursive: true, mode: 0o700 });
    rmSync(file, { force: true });
    const monitor = store.monitorsOf(d, w.id).find((m) => m.spec.id === hit.monitorId)?.spec;
    const claim = hit.claim ? store.claimsOf(d, w.id).find((c) => c.spec.id === hit.claim) : undefined;
    const prompt = prompts.wakePrompt({
      watch: w,
      hit,
      claim: claim ? { text: claim.spec.text, detail: claim.context.detail } : null,
      monitorWhy: monitor?.why ?? '',
      tool: monitor ? `${monitor.server} ${monitor.tool}` : '',
      handover: file,
    });
    const told = await tell(d, w, prompt);
    if ('error' in told) throw new Error(`Could not wake the watch's chat: ${told.error}`);
    thread = told.thread;
    since = d.ctx.now();
    await checkpoint({ sent: true, since });
  }
  const got = await awaitFile(d, thread, file, {
    watchId: w.id,
    since,
    capS: CAPS.wakeS,
    reminded: Boolean(data.reminded),
    checkpoint,
    what: 'your triage',
  });
  if (got === STOPPED) return;
  const parsed = Triage.safeParse(got);
  if (!parsed.success) {
    triageFailed(d, w.id, hit.id, got === 'late' ? 'triage ran past 10 minutes' : 'no triage handed over');
    await schedule(d, w.id);
    return;
  }
  const t = parsed.data;
  store.moveFixRow(d, hit.id, { type: 'verdict', verdict: t.verdict, summary: t.summary });
  const state = store.move(d, w.id, { type: 'triaged', verdict: t.verdict });
  // held on the owner meanwhile: where it goes on once they answer (its fix job is added then)
  const next = state === 'needs_you' ? must(d, w.id).context.resumeTo : state;
  const monitor = store.monitorsOf(d, w.id).find((m) => m.spec.id === hit.monitorId);
  const said = chatHit(d, hit);
  if (t.verdict === 'noise' && monitor && !hit.claim) {
    if (t.tune?.mute) store.moveMonitorRow(d, monitor, { type: 'noise', why: t.summary });
    else if (t.tune?.factor && monitor.spec.rule?.type === 'ratio') {
      const spec = { ...monitor.spec, rule: { ...monitor.spec.rule, factor: t.tune.factor } };
      d.db.update(watchMonitors).set({ spec }).where(eq(watchMonitors.id, monitor.id)).run();
    }
    store.log(d, w.id, 'triage', `${hit.title}: noise. ${t.summary}`.slice(0, 300));
  } else if (t.verdict === 'not_ours') {
    store.notify(d, w.id, 'hit', prompts.say.notOurs(w, said, hubOf(d.ctx)));
  } else if (next === 'fixing') {
    store.notify(d, w.id, 'hit', prompts.say.ours(w, said));
    if (state === 'fixing')
      await d.jobs.add('watch-fix', { watchId: w.id, hitId: hit.id }, { id: `fix-${safeId(hit.id)}` });
  } else {
    store.moveFixRow(d, hit.id, { type: 'failed', why: `one fix per watch (${LIMITS.fixes}): reported only` });
    store.notify(d, w.id, 'hit', prompts.say.reported(w, said));
  }
  await schedule(d, w.id);
}

// A triage that did not come back: reported with no model, and the watch goes on.
function triageFailed(d: store.Store, watchId: string, hitId: string, detail: string): void {
  const hit = store.hitRow(d, hitId);
  if (hit?.fixState === 'triage') store.moveFixRow(d, hitId, { type: 'failed', why: detail });
  store.moveIf(d, watchId, { type: 'triaged', verdict: 'noise' });
  if (hit) store.notify(d, watchId, 'hit', prompts.say.reported(must(d, watchId), chatHit(d, hit)));
}

function fixFailed(d: store.Store, w: store.WatchRow, hitId: string, detail: string): void {
  const hit = store.hitRow(d, hitId);
  if (hit?.fixState && !['merged', 'dismissed', 'declined', 'failed'].includes(hit.fixState))
    store.moveFixRow(d, hitId, { type: 'failed', why: detail });
  store.moveIf(d, w.id, { type: 'fix_over' });
  store.notify(d, w.id, 'fix', prompts.say.fixFailed(w, hubOf(d.ctx)));
}

// The owner's GitHub login, as the agent's own sign-in shows it.
const logins = new WeakMap<Gh, string>();
async function ownerLogin(gh: Gh): Promise<string> {
  const known = logins.get(gh);
  if (known) return known;
  const r = await gh(['api', 'user', '--jq', '.login']);
  const login = r.code ? '' : r.out.trim();
  if (login) logins.set(gh, login);
  return login;
}

// The fix PR the chat handed over is the one it was asked for: in the watched repository, the owner's, opened since the
// fix started, still a draft; '' when it is, else why not (a hand-over can name any PR).
export async function fixRefused(
  d: WatchDeps,
  w: store.WatchRow,
  pr: { repo: string; number: number },
  since: number,
): Promise<{ why: string } | { head: string }> {
  if (pr.repo !== w.repo) return { why: `the fix is in ${pr.repo}, not ${w.repo}` };
  const info = await prInfo(d.gh, pr.repo, pr.number).catch(() => undefined);
  if (!info) return { why: `GitHub did not show ${pr.repo}#${pr.number}` };
  const login = await ownerLogin(d.gh);
  if (!login || info.author !== login) return { why: `#${pr.number} is not the owner’s PR` };
  if (info.openedAt < since - 60) return { why: `#${pr.number} was opened before the fix started` };
  if (!info.draft) return { why: `#${pr.number} is not a draft` };
  if (!info.head) return { why: `GitHub showed no head commit for #${pr.number}` }; // a merge is always pinned to one
  return { head: info.head };
}

export async function fix(
  d: WatchDeps,
  data: { watchId: string; hitId: string; sent?: boolean; reminded?: boolean; since?: number },
  checkpoint: Checkpoint,
): Promise<void> {
  const w = must(d, data.watchId);
  let hit = store.hitRow(d, data.hitId);
  if (!hit?.fixState || w.state !== 'fixing') return;
  const file = join(folder(d, w.id), `fix-${Bun.hash(hit.id).toString(36)}.json`);
  if (hit.fixState === 'drafting') {
    let since = data.since ?? d.ctx.now();
    if (!data.sent) {
      const held = await d.pausedUntil();
      if (held && held > d.ctx.now()) throw new Later(held * 1000);
      await whenFree(d, w.thread);
      rmSync(file, { force: true });
      await d.chats.escalate?.(w.thread);
      const prompt = prompts.fixPrompt({ watch: w, hit, summary: hit.fixContext?.summary ?? '', handover: file });
      if (!(await d.chats.send(w.thread, prompt))) {
        fixFailed(d, w, hit.id, 'T3 did not take the fix');
        return;
      }
      since = d.ctx.now();
      await checkpoint({ sent: true, since });
    }
    const got = await awaitFile(d, w.thread, file, {
      watchId: w.id,
      since,
      capS: CAPS.fixS,
      reminded: Boolean(data.reminded),
      checkpoint,
      what: 'the fix PR',
    });
    if (got === STOPPED) return;
    const parsed = FixHandover.safeParse(got);
    if (!parsed.success) {
      fixFailed(d, w, hit.id, got === 'late' ? 'the fix ran past 45 minutes' : 'no fix PR handed over');
      return;
    }
    const checked = await fixRefused(d, w, parsed.data.pr, since);
    if ('why' in checked) {
      fixFailed(d, w, hit.id, `the hand-over named a PR it may not use: ${checked.why}`);
      return;
    }
    const pr = { repo: parsed.data.pr.repo, number: parsed.data.pr.number, url: prLink(parsed.data.pr) };
    store.moveFixRow(d, hit.id, { type: 'pr_opened', pr, sha: checked.head });
    store.log(d, w.id, 'the agent', `opened the fix ${pr.url}`);
    hit = store.hitRow(d, hit.id);
  }
  if (hit?.fixState === 'pr_open' && hit.fixContext?.pr) {
    const pr = hit.fixContext.pr;
    await d.gh(['pr', 'ready', String(pr.number), '-R', pr.repo]);
    if (!d.hasBot()) {
      store.moveFixRow(d, hit.id, { type: 'review_skipped', why: 'no companion with a GitHub App' });
      offer(d, w.id, hit.id);
      return;
    }
    // the companion reviews it as its GitHub App; the review job looks for its answer, so no job waits on it
    d.db
      .insert(handovers)
      .values({
        id: reviewId(hit.id),
        runId: `watch-${w.id}`,
        kind: 'review',
        repo: pr.repo,
        number: pr.number,
        state: 'open',
        created: d.ctx.now(),
      })
      .onConflictDoNothing()
      .run();
    await d.jobs.add('watch-review', { watchId: w.id, hitId: hit.id }, reviewJob(d, hit.id));
  }
}

const reviewId = (hitId: string) => `watch-${safeId(hitId)}-review`;
// each look at the review is its own delayed job, its id from the minute it runs in
const reviewJob = (d: store.Store, hitId: string) => ({
  id: `review-${safeId(hitId)}-${Math.floor(d.ctx.now() / 60)}`,
  delayMs: REVIEW_POLL_MS,
});

// The fix offered to the owner: one card with Merge and Not now.
function offer(d: store.Store, watchId: string, hitId: string): void {
  const hit = store.hitRow(d, hitId);
  if (hit?.fixState !== 'reviewed' || !hit.fixContext?.pr) return;
  store.moveFixRow(d, hit.id, { type: 'offered' });
  fixCard(d, must(d, watchId), hit.id);
}

// A fix's card: Merge (its value carries the reviewed commit, the only one it merges) and Not now.
function fixCard(d: store.Store, w: store.WatchRow, hitId: string): void {
  const hit = store.hitRow(d, hitId);
  const c = hit?.fixContext;
  if (!hit || !c?.pr) return;
  const words =
    c.review === 'approve' ? 'review: approved' : c.review === 'changes' ? 'review: changes asked' : 'not reviewed';
  const buttons: NoticeButton[] = [
    { action: 'merge', label: 'Merge', hit: hit.id, seen: c.sha },
    { action: 'decline', label: 'Not now', hit: hit.id, seen: '' },
  ];
  store.notify(d, w.id, 'fix', prompts.say.fixReady(w, chatHit(d, hit), prLink(c.pr), words), buttons);
}

// The commit a GitHub review saw (its `commit_id`), from the review's link ("…/pull/131#pullrequestreview-77"); ''
// when GitHub doesn't show it.
async function reviewedCommit(gh: Gh, pr: { repo: string; number: number }, url: string): Promise<string> {
  const id = /#pullrequestreview-(\d+)$/.exec(url)?.[1];
  if (!id) return '';
  const r = await gh(['api', `repos/${pr.repo}/pulls/${pr.number}/reviews/${id}`, '--jq', '.commit_id']);
  return r.code ? '' : r.out.trim();
}

// A look at the companion's review of a fix: its answer moves the fix on (with the commit the review saw, which the
// merge is pinned to), a hand-over not picked up or not answered in time is skipped, else it looks again in a minute.
export async function review(d: WatchDeps, data: { watchId: string; hitId: string }): Promise<void> {
  const hit = store.hitRow(d, data.hitId);
  const pr = hit?.fixContext?.pr;
  if (hit?.fixState !== 'pr_open' || !pr) return;
  const id = reviewId(hit.id);
  let row = d.db.select().from(handovers).where(eq(handovers.id, id)).get();
  if (row && !handoverOver(row.state)) {
    const late =
      row.state === 'open'
        ? d.ctx.now() - row.created >= PICKUP_S && 'the companion did not pick it up'
        : d.ctx.now() - (row.taken ?? row.created) >= REVIEW_WAIT_S && 'no answer from the companion';
    const ended = watchOver(must(d, data.watchId).state) && 'the watch ended';
    if (!late && !ended) {
      await d.jobs.add('watch-review', data, reviewJob(d, hit.id));
      return;
    }
    d.db
      .update(handovers)
      .set({ state: moveHandover(row.state, { type: 'refuse' }), problem: late || ended || '', answered: d.ctx.now() })
      .where(eq(handovers.id, id))
      .run();
    row = d.db.select().from(handovers).where(eq(handovers.id, id)).get();
  }
  const verdict = row?.state === 'done' && (row.verdict === 'approve' || row.verdict === 'changes') ? row.verdict : '';
  const sha = verdict && row ? await reviewedCommit(d.gh, pr, row.url) : '';
  if (store.hitRow(d, hit.id)?.fixState !== 'pr_open') return; // another look got there first
  if (verdict && row && sha) store.moveFixRow(d, hit.id, { type: 'reviewed', verdict, url: row.url, sha });
  else {
    const problem = verdict ? 'GitHub did not show the commit the review saw' : row?.problem;
    store.moveFixRow(d, hit.id, { type: 'review_skipped', why: problem || 'the companion did not review it' });
  }
  offer(d, data.watchId, hit.id);
}

// The owner's Merge, 6 s after their tap (an Undo takes it back until then): as the owner, through this agent's own
// GitHub sign-in, and only the commit that was reviewed.
export async function merge(d: WatchDeps, data: { watchId: string; hitId: string }): Promise<void> {
  const hit = store.hitRow(d, data.hitId);
  const pr = hit?.fixContext?.pr;
  if (hit?.fixState !== 'merging' || !pr) return;
  const sha = hit.fixContext?.sha ?? '';
  const w = must(d, data.watchId);
  if (!sha) {
    mergeFailed(d, w, hit.id, 'no reviewed commit to pin the merge to', false);
    return;
  }
  // the owner's signed Merge, read again (not its age): one written into runs.db or the queue merges nothing
  const allow = signedApproval(d, hit.fixContext?.approval ?? '');
  const want = buttonOf({ id: w.id, action: 'merge', hit: hit.id, seen: sha });
  if (allow?.action !== want.action || allow.value !== want.value) {
    mergeFailed(d, w, hit.id, 'it carries no signed Merge of this commit', false);
    return;
  }
  store.moveFixRow(d, hit.id, { type: 'run' }); // from here an Undo is refused
  const r = await d
    .gh(['pr', 'merge', String(pr.number), '-R', pr.repo, '--squash', '--match-head-commit', sha])
    .catch((error: unknown) => ({ code: 1, out: why(error) }));
  if (r.code) {
    mergeFailed(d, w, hit.id, r.out || 'GitHub refused it', /head|match/i.test(r.out));
    return;
  }
  store.moveFixRow(d, hit.id, { type: 'merged' });
  store.moveIf(d, w.id, { type: 'fix_over' });
  store.notify(d, w.id, 'fix', prompts.say.merged(w, prLink(pr)));
  await schedule(d, w.id);
}

// A merge GitHub refused: back to the owner, why kept on the hub. A fix that changed since its review is not offered
// again (another try would be refused the same way): the owner merges it on GitHub if they still want it.
function mergeFailed(d: store.Store, w: store.WatchRow, hitId: string, said: string, changed: boolean): void {
  const now = store.hitRow(d, hitId)?.fixState;
  if (now !== 'merging' && now !== 'merge_running') return;
  const detail = changed ? `it changed since it was reviewed (${said})` : said;
  store.moveFixRow(d, hitId, { type: 'merge_failed', why: detail.slice(0, 300) });
  const sha = store.hitRow(d, hitId)?.fixContext?.sha ?? '';
  const buttons: NoticeButton[] = changed
    ? [{ action: 'decline', label: 'Not now', hit: hitId, seen: '' }]
    : [
        { action: 'merge', label: 'Try again', hit: hitId, seen: sha },
        { action: 'decline', label: 'Not now', hit: hitId, seen: '' },
      ];
  store.notify(d, w.id, 'fix', prompts.say.mergeFailed(w, changed, hubOf(d.ctx)), buttons);
}

// --- the end ---------------------------------------------------------------------------------------------------------

export async function end(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = store.watchRow(d, data.watchId);
  if (!w) return;
  store.moveIf(d, w.id, { type: 'window_over', at: d.ctx.now() });
  await schedule(d, w.id);
}

// The verdict of a watch just done: each claim decided, the summary told, and a look into each claim that failed or
// wasn't confirmed (the model, in the watch's chat).
async function finish(d: WatchDeps, id: string): Promise<void> {
  judgeClaims(d, id, true);
  const w = must(d, id);
  const facts = summaryFacts(d, w);
  store.patchWatch(d, id, { summary: prompts.summaryText(facts) });
  store.notify(d, id, 'summary', prompts.chatSummary(facts, hubOf(d.ctx)));
  const looks = store
    .claimsOf(d, id)
    .filter(
      (c) =>
        c.state === 'not_confirmed' ||
        (c.state === 'failing' && !store.hitRow(d, `${id}/claim/${c.spec.id}`)?.fixState),
    )
    .slice(0, LIMITS.wakes);
  for (const c of looks)
    await d.jobs.add('watch-investigate', { watchId: id, claimId: c.id }, { id: `look-${safeId(c.id)}` });
}

export function verdictFor(d: store.Store, w: store.WatchRow) {
  return verdictOf(
    store.claimsOf(d, w.id).map((c) => c.state),
    brokeBy(store.hitsOf(d, w.id)),
  );
}

// What the end's summary says, for the hub (with each claim's why) and for a chat app (without).
export function summaryFacts(d: store.Store, w: store.WatchRow): prompts.Summary {
  const hours = w.context.releasedAt ? Math.round(((w.context.endsAt - w.context.releasedAt) / 3600) * 10) / 10 : 0;
  const claims = store.claimsOf(d, w.id).map((c) => ({ text: c.spec.text, state: c.state, detail: c.context.detail }));
  const broke = store
    .hitsOf(d, w.id)
    .filter((h) => !h.claim)
    .map((h) => {
      const c = h.fixContext;
      const outcome =
        h.fixState === 'merged'
          ? `fixed by ${c?.pr ? prLink(c.pr) : 'its PR'}`
          : h.fixState === 'waiting_owner'
            ? `fix waiting for you${c?.pr ? `: ${prLink(c.pr)}` : ''}`
            : c?.verdict === 'not_ours'
              ? 'not this PR'
              : c?.verdict === 'noise'
                ? 'noise'
                : 'reported';
      const m = store.monitorsOf(d, w.id).find((x) => x.spec.id === h.monitorId);
      return { title: m?.spec.title ?? 'a monitor', outcome, isNew: h.isNew };
    });
  return { number: w.number, hours, verdict: verdictFor(d, w), claims, broke };
}

// A claim that failed or wasn't confirmed, looked into by the model in the watch's chat: why, and a follow-up when
// there's a clear one. Its report is kept on the claim and told.
export async function investigate(
  d: WatchDeps,
  data: { watchId: string; claimId: string; sent?: boolean; reminded?: boolean; since?: number },
  checkpoint: Checkpoint,
): Promise<void> {
  const w = must(d, data.watchId);
  const claim = store.claimsOf(d, w.id).find((c) => c.id === data.claimId);
  if (!claim || claim.context.report || (claim.state !== 'not_confirmed' && claim.state !== 'failing')) return;
  const file = join(folder(d, w.id), `look-${Bun.hash(claim.id).toString(36)}.json`);
  let thread = w.thread;
  let since = data.since ?? d.ctx.now();
  if (!data.sent) {
    const held = await d.pausedUntil();
    if (held && held > d.ctx.now()) throw new Later(held * 1000);
    mkdirSync(folder(d, w.id), { recursive: true, mode: 0o700 });
    rmSync(file, { force: true });
    const monitors = store
      .monitorsOf(d, w.id)
      .filter((m) => m.spec.claim === claim.spec.id)
      .map((m) => `${m.spec.server} ${m.spec.tool}`);
    const told = await tell(
      d,
      w,
      prompts.investigatePrompt({
        watch: w,
        claim: claim.spec,
        state: claim.state,
        detail: claim.context.detail,
        tools: monitors,
        handover: file,
      }),
    );
    if ('error' in told) throw new Error(`Could not open the watch's chat: ${told.error}`);
    thread = told.thread;
    since = d.ctx.now();
    await checkpoint({ sent: true, since });
  }
  const got = await awaitFile(d, thread, file, {
    watchId: w.id,
    since,
    capS: CAPS.wakeS,
    reminded: Boolean(data.reminded),
    checkpoint,
    what: 'what you found',
  });
  if (got === STOPPED) return;
  const parsed = Investigation.safeParse(got);
  const text = parsed.success
    ? `${parsed.data.summary}${parsed.data.follow_up ? `\nFollow-up: ${parsed.data.follow_up}` : ''}`
    : 'The look into it did not come back.';
  const now = store.claimsOf(d, w.id).find((c) => c.id === claim.id);
  if (now) store.moveClaimRow(d, now, { type: 'report', text });
  if (parsed.success) store.notify(d, w.id, 'claim', prompts.say.looked(w, claim.spec.text, hubOf(d.ctx)));
}

// --- a job out of tries ------------------------------------------------------------------------------------------------

// A step whose job ran out of tries is told to its machine, so nothing waits on it for ever.
export async function jobFailed(
  d: WatchDeps,
  name: string,
  data: Record<string, unknown>,
  error: string,
): Promise<void> {
  const watchId = typeof data['watchId'] === 'string' ? data['watchId'] : '';
  const w = watchId ? store.watchRow(d, watchId) : undefined;
  if (!w) return;
  const hitId = typeof data['hitId'] === 'string' ? data['hitId'] : '';
  const detail = error.slice(0, 300);
  switch (name) {
    case 'watch-wake':
      triageFailed(d, w.id, hitId, `triage failed: ${detail}`);
      break;
    case 'watch-fix':
      fixFailed(d, w, hitId, detail);
      break;
    case 'watch-merge':
      mergeFailed(d, w, hitId, detail, false);
      break;
    case 'watch-review':
      if (store.hitRow(d, hitId)?.fixState === 'pr_open') {
        store.moveFixRow(d, hitId, { type: 'review_skipped', why: `the review could not be read: ${detail}` });
        offer(d, w.id, hitId);
      }
      break;
    case 'watch-explore':
    case 'watch-validate':
      if (store.moveIf(d, w.id, { type: 'failed', detail }))
        store.notify(d, w.id, 'needs', prompts.say.error(must(d, w.id), hubOf(d.ctx)));
      break;
    case 'watch-baseline':
      // no usual could be read: the rest runs on absolute rules and claims without a before
      for (const m of store.monitorsOf(d, w.id)) {
        if (monitorLive(m.state) && !m.baseline)
          d.db
            .update(watchMonitors)
            .set({ baseline: NO_BASELINE, lastTick: Math.max(m.lastTick, w.context.releasedAt) })
            .where(eq(watchMonitors.id, m.id))
            .run();
      }
      armClaims(d, w.id);
      break;
    case 'watch-investigate': {
      const claimId = typeof data['claimId'] === 'string' ? data['claimId'] : '';
      const c = store.claimsOf(d, w.id).find((x) => x.id === claimId);
      if (c && !c.context.report)
        store.moveClaimRow(d, c, { type: 'report', text: `Couldn’t look into it: ${detail}` });
      return;
    }
    default:
      return;
  }
  await schedule(d, w.id);
}

// --- connector sign-ins ----------------------------------------------------------------------------------------------

// The access token's expiry from mcp-remote's sign-in file, epoch s; 0 for a connector without one.
export function expiryOf(ctx: Ctx, server: string): number {
  const s = connectors.load(ctx)[server];
  if (!s?.shared) return 0;
  const file = connectors.tokenFiles(ctx, s.url).find((f) => f.endsWith('_tokens.json'));
  if (!file) return 0;
  const got = readJson(file) as { expires_at?: unknown; expires_in?: unknown } | undefined;
  if (typeof got?.expires_at === 'number') return got.expires_at > 1e12 ? got.expires_at / 1000 : got.expires_at;
  if (typeof got?.expires_in === 'number') return statSync(file).mtimeMs / 1000 + got.expires_in;
  return 0;
}

// Watches held on this connector's sign-in, or freed by it.
async function spreadSignin(d: WatchDeps, server: string, state: SigninState, detail: string): Promise<void> {
  for (const w of store.allWatches(d, 200)) {
    if (watchOver(w.state) || !store.monitorsOf(d, w.id).some((m) => m.spec.server === server)) continue;
    if (state === 'needs_signin' && store.moveIf(d, w.id, { type: 'signin_lost', server, detail })) {
      store.notify(d, w.id, 'needs', prompts.say.signin(must(d, w.id), server));
    } else if (state === 'not_connected' && store.moveIf(d, w.id, { type: 'not_connected', server, detail })) {
      store.notify(d, w.id, 'needs', prompts.say.connect(must(d, w.id), server));
    } else if (signinUsable(state) && w.state === 'needs_you' && w.context.need?.server === server) {
      store.moveIf(d, w.id, { type: 'signed_in' });
      await retryStep(d, w.id);
    }
  }
}

async function signinFailed(d: WatchDeps, server: string, detail: string): Promise<void> {
  const snap = store.signinOf(d, server);
  if (!snap.can({ type: 'auth_failed', why: detail })) return;
  store.moveSigninRow(d, server, { type: 'auth_failed', why: detail });
  await spreadSignin(d, server, 'needs_signin', detail);
}

// Whether the connector answers now (a token connector's only sign-in check: it has no expiry).
async function answers(d: WatchDeps, server: string): Promise<boolean> {
  try {
    await d.mcp.tools(server);
    return true;
  } catch {
    return false;
  }
}

// The connector's sign-in looked at, renewed through mcp-remote when it nears expiry; its state. Two checks of one
// connector can run at once: a move its machine no longer takes is skipped, never thrown.
export async function checkSignin(d: WatchDeps, server: string): Promise<SigninState> {
  const before = store.signinOf(d, server).value;
  const spec = specOf(d.ctx, server);
  const connected = spec !== undefined && spec !== 'not_signed_in';
  const now = d.ctx.now();
  let state = before;
  const go = (e: Parameters<typeof store.moveSigninRow>[2]): boolean => {
    if (!store.signinOf(d, server).can(e)) return false;
    state = store.moveSigninRow(d, server, e);
    return true;
  };
  if (!connected) {
    if (before !== 'not_connected') go({ type: 'disconnected' });
  } else {
    const exp = expiryOf(d.ctx, server);
    const updated = store.signinRows(d).find((r) => r.server === server)?.updated ?? now;
    if (before === 'not_connected') go({ type: 'connected', expiresAt: exp });
    else if (before === 'needs_signin' && (exp > now || (exp === 0 && (await answers(d, server)))))
      go({ type: 'signed_in', expiresAt: exp });
    else if (before === 'refreshing' && now - updated > REFRESH_STUCK_S) go({ type: 'lapsed' });
    if ((state === 'ok' || state === 'expired') && exp && exp - now < REFRESH_AHEAD_S && go({ type: 'due' })) {
      try {
        await d.mcp.tools(server); // mcp-remote renews the token under its lease on the way
        go({ type: 'refreshed', expiresAt: expiryOf(d.ctx, server) });
      } catch (error) {
        if (error instanceof McpError && error.kind === 'auth') go({ type: 'auth_failed', why: error.message });
        else go({ type: 'refresh_failed', why: why(error), pastExpiry: exp <= now });
      }
    }
  }
  if (state !== before) await spreadSignin(d, server, state, `${server}: ${state.replace('_', ' ')}`);
  return state;
}

export async function signin(d: WatchDeps, data: { server: string }): Promise<void> {
  await checkSignin(d, data.server);
}

// --- what the owner does ---------------------------------------------------------------------------------------------

// How many asks the owner has waiting: one per watch held on them for a need, one per fix waiting for their Merge (the
// hub's Needs you lists the same, one row each, from the watches the list route shows).
export function asksOf(d: store.Store): number {
  const held = store.watchesIn(d, 'needs_you').filter((w) => w.context.need).length;
  return held + store.hitsWithFix(d, 'waiting_owner').length;
}

// The step a watch goes on with after its need is resolved.
async function retryStep(d: WatchDeps, id: string): Promise<void> {
  const w = must(d, id);
  if (w.state === 'mapping') await d.jobs.add('watch-explore', { watchId: id }, { id: `explore-${id}-${Date.now()}` });
  else if (w.state === 'validating')
    await d.jobs.add('watch-validate', { watchId: id }, { id: `validate-${id}-${Date.now()}` });
  // a triage or fix the hold cut short (its job ended, or failed out of tries) runs again where it was
  for (const hit of store.hitsOf(d, id)) {
    if (w.state === 'hit' && hit.fixState === 'triage')
      await d.jobs.add('watch-wake', { watchId: id, hitId: hit.id }, { id: `wake-${safeId(hit.id)}`, fresh: true });
    if (w.state === 'fixing' && (hit.fixState === 'drafting' || hit.fixState === 'pr_open'))
      await d.jobs.add('watch-fix', { watchId: id, hitId: hit.id }, { id: `fix-${safeId(hit.id)}`, fresh: true });
  }
  await afterMove(d, id);
}

const mergeJob = (hitId: string) => `merge-${safeId(hitId)}`;

export async function act(d: WatchDeps, input: ActInput): Promise<string> {
  const w = store.watchRow(d, input.id);
  if (!w) throw refuse(404, 'No such watch.');
  const by = input.by || 'the owner';
  const refused = (text: string): never => {
    throw refuse(409, text);
  };
  // a confirm, merge or undo goes on only with the owner's signed approval of what it shows now (approval.ts)
  const gate = (approval: string, seen: string, hit?: string, again?: () => void): void => {
    const why = approvalRefused(d, { id: w.id, action: input.action, seen, ...(hit && { hit }) }, approval);
    if (why === CHANGED) {
      again?.();
      refused('This changed since you saw it: look at it again before you say yes.');
    }
    if (why) throw refuse(403, `Do that on the hub, or with its button in chat: ${why}.`);
  };
  switch (input.action) {
    case 'stop': {
      if (!store.moveIf(d, w.id, { type: 'stop', by })) refused('It is already over.');
      // its steps see it over at their next look; its fixes end, and nothing it hasn't posted yet asks anything more
      for (const hit of store.hitsOf(d, w.id)) {
        if (!hit.fixState || !store.fixCan(hit, { type: 'stopped', why: '' })) continue;
        if (hit.fixState === 'merging') await d.jobs.cancel(mergeJob(hit.id));
        store.moveFixRow(d, hit.id, { type: 'stopped', why: `the watch was stopped by ${by}` });
      }
      for (const n of store.waitingNotices(d)) if (n.watchId === w.id) store.noticeTaken(d, n.id);
      if (w.thread) await d.chats.stop(w.thread).catch(() => undefined);
      store.log(d, w.id, by, 'stopped it');
      store.notify(d, w.id, 'summary', prompts.say.stopped(w));
      await schedule(d, w.id);
      return `Stopped watching #${w.number}.`;
    }
    case 'extend': {
      const base = w.context.endsAt || d.ctx.now();
      if (!store.moveIf(d, w.id, { type: 'extend', endsAt: base + input.hours * 3600 }))
        refused(
          w.context.releasedAt ? 'A watch runs 24 h after release at most.' : 'It extends once it is in production.',
        );
      store.log(d, w.id, by, `extended it by ${input.hours} h`);
      await afterMove(d, w.id);
      return `Watching #${w.number} ${input.hours} h longer.`;
    }
    case 'check': {
      if (!TICKING.has(w.state) || !baselineTaken(d, w.id)) refused('It checks once it is in production.');
      await d.jobs.add('watch-tick', { watchId: w.id }, { id: `check-${w.id}-${Date.now()}` });
      store.log(d, w.id, by, 'asked for a check now');
      return 'Checking now.';
    }
    case 'confirm': {
      if (!w.asks.length || w.context.need?.kind !== 'confirm') refused('Nothing to approve.');
      // an Allow shown other calls (the plan was mapped again since) approves nothing: the new calls are asked for
      gate(input.approval, asksSeen(w.repo, w.asks), undefined, () => {
        askConfirm(d, w);
      });
      if (!store.moveIf(d, w.id, { type: 'confirmed' })) refused('Nothing to approve.');
      store.approve(d, w.repo, w.asks, by, input.approval);
      store.patchWatch(d, w.id, { asks: [] });
      const calls = w.asks.map((a) => `${a.server}/${a.tool}`).join(', ');
      store.log(d, w.id, by, `approved ${calls} for #${w.number}`);
      await retryStep(d, w.id);
      return `Watching #${w.number} to production.`;
    }
    case 'answer': {
      store.patchWatch(d, w.id, { answer: input.text });
      if (!store.moveIf(d, w.id, { type: 'answered' })) refused('It is not waiting for that.');
      store.log(d, w.id, by, 'said what to change');
      await retryStep(d, w.id);
      return 'Thanks: mapping it again with that.';
    }
    case 'retry': {
      const need = w.context.need?.kind;
      const event = need === 'error' ? 'retry' : 'signed_in';
      if (!store.moveIf(d, w.id, { type: event })) refused('Nothing to retry.');
      store.log(d, w.id, by, 'retried it');
      await retryStep(d, w.id);
      return 'Going on.';
    }
    case 'mute':
    case 'unmute': {
      const row = store.monitorsOf(d, w.id).find((m) => m.spec.id === input.monitor);
      if (!row) throw refuse(404, 'No such monitor.');
      const event = input.action === 'mute' ? { type: 'mute' as const, by, why: '' } : { type: 'unmute' as const };
      try {
        store.moveMonitorRow(d, row, event);
      } catch {
        refused(input.action === 'mute' ? 'It is not running.' : 'It cannot come back.');
      }
      store.log(d, w.id, by, `${input.action}d ${row.spec.title}`);
      return input.action === 'mute' ? `Muted ${row.spec.title}.` : `${row.spec.title} is back on.`;
    }
    case 'merge':
    case 'undo':
    case 'decline': {
      const hit = store.hitRow(d, input.hit);
      if (hit?.watchId !== w.id || !hit.fixState) throw refuse(404, 'No such fix.');
      if (input.action !== 'decline')
        gate(input.approval, hit.fixContext?.sha ?? '', hit.id, () => {
          if (hit.fixState === 'waiting_owner') fixCard(d, w, hit.id);
        });
      const event =
        input.action === 'merge'
          ? { type: 'merge' as const, by, approval: input.approval }
          : input.action === 'undo'
            ? { type: 'undo' as const }
            : { type: 'decline' as const, by };
      try {
        store.moveFixRow(d, hit.id, event);
      } catch {
        refused(input.action === 'undo' ? 'Too late: it is merging.' : 'That fix is not waiting for you any more.');
      }
      const url = hit.fixContext?.pr?.url ?? 'the fix';
      if (input.action === 'merge') {
        store.log(d, w.id, by, `merged ${url}`);
        await d.jobs.cancel(mergeJob(hit.id));
        await d.jobs.add('watch-merge', { watchId: w.id, hitId: hit.id }, { id: mergeJob(hit.id), delayMs: UNDO_MS });
        return `Merging #${hit.fixContext?.pr?.number ?? ''} in 6 s.`;
      }
      if (input.action === 'undo') {
        await d.jobs.cancel(mergeJob(hit.id));
        store.log(d, w.id, by, `took back the merge of ${url}`);
        return 'Undone: nothing was merged.';
      }
      store.log(d, w.id, by, `declined ${url}`);
      store.moveIf(d, w.id, { type: 'fix_over' });
      await schedule(d, w.id);
      return 'Left it unmerged.';
    }
  }
}
