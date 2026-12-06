// The watch's steps, each run by a job on the agent's `watch` queue (jobs.ts): start, the exploration chat and its
// validation, the release poll, the baseline, the ticks, a wake's triage, the fix and the owner's merge, the window's
// end, and each connector's sign-in. Every change of state is an event to a machine (store.ts); the model runs only in
// the exploration and when a monitor fires.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { ActInput, Called, NoticeButton } from '@agentlab/contracts/watch';
import { repoFolder } from '@agentlab/docket';
import { refuse } from '@agentlab/contracts/fastify';
import * as connectors from '../connectors.ts';
import type { Ctx } from '../ctx.ts';
import { handovers, watches, watchHits, watchMonitors, watchPoints } from '../db/index.ts';
import type { Chats } from '../docket/chats.ts';
import { handoverOver, moveHandover } from '../docket/handover-machine.ts';
import type { Workspace } from '../docket/repos.ts';
import { freshMonitor, monitorLive } from './monitor-machine.ts';
import { argsFit, McpError, specOf, type Mcp, type Tool } from './mcp.ts';
import * as prompts from './prompts.ts';
import { readAnswer, ReadError } from './read.ts';
import { prDiff, prInfo, prRef, releaseSeen, signalWords, type Gh } from './release.ts';
import { baselineOf, judge, tickEveryMs, tickWindow } from './rules.ts';
import { signinUsable, type SigninState } from './signin-machine.ts';
import {
  absolute,
  fill,
  FixHandover,
  Handover,
  type Monitor,
  Triage,
  windowed,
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
const PICKUP_S = 300; // the companion looks for hand-overs every minute
const REVIEW_WAIT_S = 3 * 3600;

export type JobName =
  | 'watch-explore'
  | 'watch-validate'
  | 'watch-release'
  | 'watch-baseline'
  | 'watch-tick'
  | 'watch-wake'
  | 'watch-fix'
  | 'watch-merge'
  | 'watch-end'
  | 'watch-signin';

// The queue as the steps use it (jobs.ts puts BullMQ behind it; job ids make a step sent twice one job).
export interface WatchJobs {
  add(name: JobName, data: Record<string, unknown>, opts?: { id?: string; delayMs?: number }): Promise<void>;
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

const idle = (ms: number) => Bun.sleep(ms);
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

function must(d: store.Store, id: string): store.WatchRow {
  const row = store.watchRow(d, id);
  if (!row) throw new Error(`no watch ${id}`);
  return row;
}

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
  const config = store.repos(d.ctx)[ref.repo];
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

// Waits for the chat to end and hands back its file: after one reminder when it is missing, undefined when still not
// there; 'late' when the chat ran past its cap (it is stopped).
async function awaitFile(
  d: WatchDeps,
  thread: string,
  path: string,
  o: { since: number; capS: number; reminded: boolean; checkpoint: Checkpoint; what: string },
): Promise<unknown> {
  let reminded = o.reminded;
  for (;;) {
    if (await d.chats.running(thread)) {
      if (d.ctx.now() - o.since > o.capS) {
        await d.chats.stop(thread).catch(() => undefined);
        return 'late';
      }
      await idle(d.pollMs);
      continue;
    }
    if (existsSync(path)) return readJson(path) ?? { unreadable: true };
    if (reminded) return undefined;
    await d.chats.send(thread, `The watch is waiting for ${path} (${o.what}). Write it now, then end your turn.`);
    reminded = true;
    await o.checkpoint({ reminded: true });
    await idle(d.pollMs);
  }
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
    const prompt = prompts.explorePrompt({
      watch: w,
      diff: await prDiff(d.gh, w.repo, w.number),
      files: (await prInfo(d.gh, w.repo, w.number).catch(() => undefined))?.files ?? [],
      config: w.config ?? undefined,
      connectors: connectorList(d.ctx),
      handover: file,
    });
    if (!thread || !(await d.chats.send(thread, prompt))) {
      const started = await d.chats.start(
        await projectOf(d, w.repo),
        `Watch #${w.number}: ${w.title}`,
        prompt,
        'standard',
      );
      if ('error' in started) {
        store.move(d, w.id, { type: 'failed', detail: `Could not start the exploration chat: ${started.error}` });
        store.notify(d, w.id, 'needs', prompts.say.error(must(d, w.id), started.error));
        return;
      }
      thread = started.thread;
      store.patchWatch(d, w.id, { thread });
    }
    since = d.ctx.now();
    await checkpoint({ sent: true, since });
  }
  await handOver(d, w.id, thread, file, { since, reminded: Boolean(data.reminded), checkpoint });
}

// The exploration's hand-over: its monitors stored for validation, or why it can't watch.
async function handOver(
  d: WatchDeps,
  id: string,
  thread: string,
  file: string,
  o: { since: number; reminded: boolean; checkpoint: Checkpoint },
): Promise<void> {
  const got = await awaitFile(d, thread, file, { ...o, capS: CAPS.exploreS, what: 'the monitors' });
  if (must(d, id).state !== 'mapping') return; // stopped meanwhile
  if (got === 'late' || got === undefined) {
    const detail =
      got === 'late'
        ? 'the exploration ran past 15 minutes and was stopped'
        : 'the exploration ended without handing over its monitors';
    store.move(d, id, { type: 'failed', detail });
    store.notify(d, id, 'needs', prompts.say.error(must(d, id), detail));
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
  const config =
    w.config ?? (h.release ? { release: h.release, hours: w.context.hours, learned: '', confirmed: false } : null);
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
  const fresh = freshMonitor();
  for (const m of h.monitors) {
    d.db
      .insert(watchMonitors)
      .values({ id: `${id}/${m.id}`, watchId: id, spec: m, state: 'proposed', context: fresh.context })
      .run();
  }
  store.move(d, id, { type: 'mapped' });
  await d.jobs.add('watch-validate', { watchId: id }, { id: `validate-${id}-${Date.now()}` });
}

// --- validation ------------------------------------------------------------------------------------------------------

async function tryMonitor(d: WatchDeps, m: Monitor, tools: Map<string, Tool[]>): Promise<string> {
  if (!windowed(m.args)) return `${m.id}: its arguments carry no time window ({{start}}, {{end}}, {{minutes}}, ...)`;
  let list = tools.get(m.server);
  if (!list) {
    list = await d.mcp.tools(m.server);
    tools.set(m.server, list);
  }
  const tool = list.find((t) => t.name === m.tool);
  if (!tool) return `${m.id}: ${m.server} has no tool ${m.tool}`;
  const fit = argsFit(tool, m.args);
  if (fit) return `${m.id}: ${fit}`;
  const now = d.ctx.now();
  try {
    readAnswer(
      await d.mcp.call(m.server, m.tool, fill(m.args, { from: now - 3600, to: now }) as Record<string, unknown>),
      m.read,
    );
  } catch (error) {
    if (error instanceof ReadError) return `${m.id}: ${error.message}`;
    throw error;
  }
  return '';
}

export async function validate(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = must(d, data.watchId);
  if (w.state !== 'validating') return;
  const tools = new Map<string, Tool[]>();
  const failures: string[] = [];
  let repairable = 0; // failures the chat can fix (not a connector's sign-in)
  const blocked = new Map<string, McpError>();
  let armed = 0;
  for (const row of store.monitorsOf(d, w.id)) {
    if (row.state === 'proposed') store.moveMonitorRow(d, row, { type: 'validate' });
    const fresh = { ...row, state: 'validating' as const };
    const m = row.spec;
    let failed = '';
    const held = blocked.get(m.server);
    if (held) failed = `${m.id}: ${held.message}`;
    else {
      try {
        failed = await tryMonitor(d, m, tools);
        if (failed) repairable += 1;
      } catch (error) {
        const e = error instanceof McpError ? error : new McpError('down', why(error));
        if (e.kind !== 'down') blocked.set(m.server, e);
        else repairable += 1;
        failed = `${m.id}: ${e.message}`;
      }
    }
    if (failed) {
      store.moveMonitorRow(d, fresh, { type: 'invalid', why: failed });
      failures.push(failed);
    } else {
      store.moveMonitorRow(d, fresh, { type: 'valid' });
      armed += 1;
    }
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
  if (!armed) {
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
  const confirm = !w.config?.confirmed;
  if (confirm && !w.config) {
    store.patchWatch(d, w.id, {
      config: {
        release: { kind: 'github-deployment', environment: 'production' },
        hours: w.context.hours,
        learned: '',
        confirmed: false,
      },
    });
  }
  const state = store.move(d, w.id, { type: 'validated', confirm });
  const after = must(d, w.id);
  const dropped = prompts.say.armed(after, armed, failures);
  if (dropped) store.notify(d, w.id, 'started', dropped);
  if (state === 'needs_you' && after.config) {
    store.notify(d, w.id, 'needs', prompts.say.confirm(after, signalWords(after.config.release)), [
      { action: 'confirm', label: 'Use this setup', hit: '' },
      { action: 'stop', label: 'Stop watching', hit: '' },
    ]);
  }
  await afterMove(d, w.id);
}

// --- release ---------------------------------------------------------------------------------------------------------

export async function release(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = store.watchRow(d, data.watchId);
  if (!w || watchOver(w.state)) {
    if (w) await schedule(d, w.id);
    return;
  }
  const pr = await prInfo(d.gh, w.repo, w.number);
  if (pr.title && pr.title !== w.title) store.patchWatch(d, w.id, { title: pr.title });
  if (pr.state === 'CLOSED' && store.moveIf(d, w.id, { type: 'closed' })) {
    store.notify(d, w.id, 'summary', prompts.say.expired(must(d, w.id), 'it was closed without merging'));
    await schedule(d, w.id);
    return;
  }
  if (pr.state === 'MERGED' && !w.context.merged) store.moveIf(d, w.id, { type: 'merged', sha: pr.mergeSha });
  await followFixes(d, w.id);
  const now = must(d, w.id);
  if (now.context.merged && now.config) {
    const released = now.context.releasedAt > 0;
    const seen = await releaseSeen(
      d.gh,
      d.mcp,
      w.repo,
      now.config.release,
      now.context.mergeSha || pr.mergeSha,
      released,
    );
    if (seen.kind === 'released' && store.moveIf(d, w.id, { type: 'released', at: seen.at })) {
      store.log(d, w.id, 'agentlab', `in production: ${seen.label}`);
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

// A fix the owner merged on GitHub ends its wait.
async function followFixes(d: WatchDeps, id: string): Promise<void> {
  for (const hit of store.hitsOf(d, id)) {
    if (hit.fixState !== 'waiting_owner' || !hit.fixContext?.pr) continue;
    const pr = await prInfo(d.gh, hit.fixContext.pr.repo, hit.fixContext.pr.number).catch(() => undefined);
    if (pr?.state === 'MERGED') {
      store.moveFixRow(d, hit.id, { type: 'merged' });
      store.moveIf(d, id, { type: 'fix_over' });
      store.log(d, id, 'the owner', `merged the fix ${pr.url} on GitHub`);
    }
  }
}

// After a move: a release just seen starts the baseline and the window's end.
async function afterMove(d: WatchDeps, id: string): Promise<void> {
  const w = must(d, id);
  if (w.state === 'watching' && w.context.releasedAt && !store.monitorsOf(d, id).some((m) => m.baseline)) {
    await d.jobs.add('watch-baseline', { watchId: id }, { id: `baseline-${id}` });
  }
  if (w.context.endsAt) {
    const delayMs = Math.max(0, (w.context.endsAt - d.ctx.now()) * 1000);
    await d.jobs.add('watch-end', { watchId: id }, { id: `end-${id}-${Math.round(w.context.endsAt)}`, delayMs });
  }
  await schedule(d, id);
}

// The watch's job schedulers as its state needs them: the release poll and the ticks.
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
    return;
  }
  const releaseEvery = w.context.merged ? (w.context.releasedAt ? 5 : 2) * 60_000 : 10 * 60_000;
  await d.jobs.every(releaseKey, releaseEvery, 'watch-release', { watchId: id });
  const ticking: WatchState[] = ['watching', 'hit', 'fixing'];
  if (ticking.includes(w.state) && w.context.releasedAt) {
    await d.jobs.every(tickKey, tickEveryMs(w.context.releasedAt, d.ctx.now()), 'watch-tick', { watchId: id });
  } else await d.jobs.unschedule(tickKey);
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

async function reading(d: WatchDeps, m: Monitor, w: Window) {
  return readAnswer(await d.mcp.call(m.server, m.tool, fill(m.args, w) as Record<string, unknown>), m.read);
}

export async function baseline(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = must(d, data.watchId);
  const t0 = w.context.releasedAt;
  if (!t0) return;
  for (const row of store.monitorsOf(d, w.id)) {
    if (!monitorLive(row.state) || row.baseline) continue;
    const m = row.spec;
    const days: Record<string, number>[] = [];
    try {
      days.push((await reading(d, m, { from: t0 - 86400, to: t0 })).groups);
      if (absolute(m.args)) days.push((await reading(d, m, { from: t0 - 8 * 86400, to: t0 - 7 * 86400 })).groups);
    } catch (error) {
      store.moveMonitorRow(d, row, { type: 'missed', why: `baseline: ${why(error)}` });
      if (!days.length) continue;
    }
    d.db
      .update(watchMonitors)
      .set({ baseline: baselineOf(days, m.read.op), lastTick: Math.max(row.lastTick, t0) })
      .where(eq(watchMonitors.id, row.id))
      .run();
  }
  await schedule(d, w.id);
}

function hitId(watchId: string, monitorId: string, group: string): string {
  return `${watchId}/${monitorId}/${Bun.hash(group).toString(36)}`;
}

export async function tick(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = must(d, data.watchId);
  if (!['watching', 'hit', 'fixing'].includes(w.state)) return;
  const now = d.ctx.now();
  const usable = new Map<string, SigninState>();
  const fresh: string[] = [];
  for (const row of store.monitorsOf(d, w.id)) {
    if (!monitorLive(row.state)) continue;
    const m = row.spec;
    if (!usable.has(m.server)) usable.set(m.server, await checkSignin(d, m.server));
    const win = tickWindow(row.lastTick || w.context.releasedAt, now);
    const minutes = (win.to - win.from) / 60;
    const point = { id: `${row.id}/${Math.round(win.to)}`, watchId: w.id, monitorId: m.id, from: win.from, to: win.to };
    if (!signinUsable(usable.get(m.server) ?? 'not_connected')) {
      const missed = `${m.server} needs a sign-in`;
      store.moveMonitorRow(d, row, { type: 'missed', why: missed });
      d.db
        .insert(watchPoints)
        .values({ ...point, value: 0, usual: 0, verdict: 'missed', why: missed })
        .onConflictDoNothing()
        .run();
      continue;
    }
    let got;
    try {
      got = await reading(d, m, win);
    } catch (error) {
      if (error instanceof McpError && error.kind === 'auth') await signinFailed(d, m.server, error.message);
      store.moveMonitorRow(d, row, { type: 'missed', why: why(error) });
      d.db
        .insert(watchPoints)
        .values({ ...point, value: 0, usual: 0, verdict: 'missed', why: why(error) })
        .onConflictDoNothing()
        .run();
      continue;
    }
    const judged = judge(m.rule, m.read.op, got.groups, minutes, row.baseline);
    const fired = judged.filter((j) => j.fired);
    const value = judged.reduce((a, j) => (m.read.op === 'value' ? Math.max(a, j.value) : a + j.value), 0);
    const usual = judged.reduce((a, j) => (m.read.op === 'value' ? Math.max(a, j.usual) : a + j.usual), 0);
    d.db
      .insert(watchPoints)
      .values({ ...point, value, usual, verdict: fired.length ? 'fired' : 'quiet', why: '' })
      .onConflictDoNothing()
      .run();
    d.db.update(watchMonitors).set({ lastTick: win.to }).where(eq(watchMonitors.id, row.id)).run();
    store.moveMonitorRow(d, row, { type: fired.length ? 'fired' : 'quiet' });
    for (const j of fired) {
      const id = hitId(w.id, m.id, j.group);
      const title = j.group || m.title;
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
      d.db
        .insert(watchHits)
        .values({
          id,
          watchId: w.id,
          monitorId: m.id,
          group: j.group,
          title,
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
        .run();
      fresh.push(id);
    }
  }
  for (const id of fresh) await fired(d, w.id, id);
  await schedule(d, w.id);
}

// A new signature: a severe one is told at once; the first wakes the model while wakes are left, the others are
// reported with no model.
async function fired(d: WatchDeps, watchId: string, id: string): Promise<void> {
  const hit = store.hitRow(d, id);
  if (!hit) return;
  const w = must(d, watchId);
  if (hit.severe) store.notify(d, watchId, 'severe', prompts.say.severe(w, hit));
  const state = store.move(d, watchId, { type: 'hit' });
  if (state === 'hit' && w.state === 'watching') {
    store.startFix(d, id);
    await d.jobs.add('watch-wake', { watchId, hitId: id }, { id: `wake-${safeId(id)}` });
  } else if (!hit.severe) store.notify(d, watchId, 'hit', prompts.say.reported(w, hit));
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
    const prompt = prompts.wakePrompt({
      watch: w,
      hit,
      monitorWhy: monitor?.why ?? '',
      tool: monitor ? `${monitor.server} ${monitor.tool}` : '',
      handover: file,
    });
    if (!thread || !(await d.chats.send(thread, prompt))) {
      const started = await d.chats.start(
        await projectOf(d, w.repo),
        `Watch #${w.number}: ${w.title}`,
        prompt,
        'standard',
      );
      if ('error' in started) throw new Error(`Could not wake the watch's chat: ${started.error}`);
      thread = started.thread;
      store.patchWatch(d, w.id, { thread });
    }
    since = d.ctx.now();
    await checkpoint({ sent: true, since });
  }
  const got = await awaitFile(d, thread, file, {
    since,
    capS: CAPS.wakeS,
    reminded: Boolean(data.reminded),
    checkpoint,
    what: 'your triage',
  });
  const parsed = Triage.safeParse(got);
  if (!parsed.success) {
    store.moveFixRow(d, hit.id, {
      type: 'failed',
      why: got === 'late' ? 'triage ran past 10 minutes' : 'no triage handed over',
    });
    store.moveIf(d, w.id, { type: 'triaged', verdict: 'noise' });
    store.notify(d, w.id, 'hit', prompts.say.reported(w, hit));
    await schedule(d, w.id);
    return;
  }
  const t = parsed.data;
  store.moveFixRow(d, hit.id, { type: 'verdict', verdict: t.verdict, summary: t.summary });
  const state = store.move(d, w.id, { type: 'triaged', verdict: t.verdict });
  const monitor = store.monitorsOf(d, w.id).find((m) => m.spec.id === hit.monitorId);
  if (t.verdict === 'noise' && monitor) {
    if (t.tune?.mute) store.moveMonitorRow(d, monitor, { type: 'noise', why: t.summary });
    else if (t.tune?.factor && monitor.spec.rule.type === 'ratio') {
      const spec = { ...monitor.spec, rule: { ...monitor.spec.rule, factor: t.tune.factor } };
      d.db.update(watchMonitors).set({ spec }).where(eq(watchMonitors.id, monitor.id)).run();
    }
    store.log(d, w.id, 'triage', `${hit.title}: noise. ${t.summary}`.slice(0, 300));
  } else if (t.verdict === 'not_ours') {
    store.notify(d, w.id, 'hit', prompts.say.notOurs(w, hit, t.summary));
  } else if (state === 'fixing') {
    store.notify(d, w.id, 'hit', prompts.say.ours(w, hit));
    await d.jobs.add('watch-fix', { watchId: w.id, hitId: hit.id }, { id: `fix-${safeId(hit.id)}` });
  } else {
    store.moveFixRow(d, hit.id, { type: 'failed', why: `one fix per watch (${LIMITS.fixes}): reported only` });
    store.notify(d, w.id, 'hit', prompts.say.reported(w, hit));
  }
  await schedule(d, w.id);
}

function fixFailed(d: WatchDeps, w: store.WatchRow, hitId: string, detail: string): void {
  store.moveFixRow(d, hitId, { type: 'failed', why: detail });
  store.moveIf(d, w.id, { type: 'fix_over' });
  store.notify(d, w.id, 'fix', `Couldn't draft a fix for #${w.number}: ${detail}`);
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
      since,
      capS: CAPS.fixS,
      reminded: Boolean(data.reminded),
      checkpoint,
      what: 'the fix PR',
    });
    const parsed = FixHandover.safeParse(got);
    if (!parsed.success) {
      fixFailed(d, w, hit.id, got === 'late' ? 'the fix ran past 45 minutes' : 'no fix PR handed over');
      return;
    }
    store.moveFixRow(d, hit.id, { type: 'pr_opened', pr: parsed.data.pr });
    store.log(d, w.id, 'the agent', `opened the fix ${parsed.data.pr.url}`);
    hit = store.hitRow(d, hit.id);
  }
  if (hit?.fixState === 'pr_open' && hit.fixContext?.pr) {
    const pr = hit.fixContext.pr;
    await d.gh(['pr', 'ready', String(pr.number), '-R', pr.repo]);
    const review = d.hasBot()
      ? await companionReview(d, w.id, hit.id, pr)
      : { problem: 'no companion with a GitHub App' };
    if ('verdict' in review)
      store.moveFixRow(d, hit.id, { type: 'reviewed', verdict: review.verdict, url: review.url });
    else store.moveFixRow(d, hit.id, { type: 'review_skipped', why: review.problem });
    hit = store.hitRow(d, hit.id);
  }
  if (hit?.fixState === 'reviewed' && hit.fixContext?.pr) {
    store.moveFixRow(d, hit.id, { type: 'offered' });
    const c = hit.fixContext;
    const words =
      c.review === 'approve' ? 'review: approved' : c.review === 'changes' ? 'review: changes asked' : 'not reviewed';
    const buttons: NoticeButton[] = [
      { action: 'merge', label: 'Merge', hit: hit.id },
      { action: 'decline', label: 'Not now', hit: hit.id },
    ];
    store.notify(d, w.id, 'fix', prompts.say.fixReady(must(d, w.id), hit, c.pr?.url ?? '', words), buttons);
  }
}

// The fix PR handed to the owner's companion to review as its GitHub App (the bridge's hand-overs), and its answer.
async function companionReview(
  d: WatchDeps,
  watchId: string,
  hitId: string,
  pr: { repo: string; number: number },
): Promise<{ verdict: 'approve' | 'changes'; url: string } | { problem: string }> {
  const id = `watch-${safeId(hitId)}-review`;
  d.db
    .insert(handovers)
    .values({
      id,
      runId: `watch-${watchId}`,
      kind: 'review',
      repo: pr.repo,
      number: pr.number,
      state: 'open',
      created: d.ctx.now(),
    })
    .onConflictDoNothing()
    .run();
  for (;;) {
    const row = d.db.select().from(handovers).where(eq(handovers.id, id)).get();
    if (!row) return { problem: 'the hand-over went missing' };
    if (handoverOver(row.state)) {
      if (row.state === 'done' && (row.verdict === 'approve' || row.verdict === 'changes'))
        return { verdict: row.verdict, url: row.url };
      return { problem: row.problem || 'the companion did not review it' };
    }
    const late =
      row.state === 'open'
        ? d.ctx.now() - row.created >= PICKUP_S && 'the companion did not pick it up'
        : d.ctx.now() - (row.taken ?? row.created) >= REVIEW_WAIT_S && 'no answer from the companion';
    if (late) {
      d.db
        .update(handovers)
        .set({ state: moveHandover(row.state, { type: 'refuse' }), problem: late, answered: d.ctx.now() })
        .where(eq(handovers.id, id))
        .run();
      continue;
    }
    if (watchOver(must(d, watchId).state)) return { problem: 'the watch ended' };
    await idle(d.pollMs);
  }
}

// The owner's Merge: as the owner, through this agent's own GitHub sign-in.
export async function merge(d: WatchDeps, data: { watchId: string; hitId: string }): Promise<void> {
  const hit = store.hitRow(d, data.hitId);
  const pr = hit?.fixContext?.pr;
  if (hit?.fixState !== 'merging' || !pr) return;
  const r = await d.gh(['pr', 'merge', String(pr.number), '-R', pr.repo, '--squash']);
  const w = must(d, data.watchId);
  if (r.code) {
    store.moveFixRow(d, hit.id, { type: 'merge_failed', why: r.out.slice(0, 300) || 'GitHub refused it' });
    store.notify(d, w.id, 'fix', prompts.say.mergeFailed(w, r.out || 'GitHub refused it'), [
      { action: 'merge', label: 'Try again', hit: hit.id },
      { action: 'decline', label: 'Not now', hit: hit.id },
    ]);
    return;
  }
  store.moveFixRow(d, hit.id, { type: 'merged' });
  store.moveIf(d, w.id, { type: 'fix_over' });
  store.notify(d, w.id, 'fix', prompts.say.merged(w, pr.url));
  await schedule(d, w.id);
}

// --- the end ---------------------------------------------------------------------------------------------------------

export function summaryOf(d: store.Store, w: store.WatchRow): string {
  const monitors = store.monitorsOf(d, w.id).filter((m) => m.context.disabled !== 'invalid');
  const checks = new Set(
    d.db
      .select({ to: watchPoints.to })
      .from(watchPoints)
      .where(eq(watchPoints.watchId, w.id))
      .all()
      .map((p) => p.to),
  ).size;
  const hits = store.hitsOf(d, w.id);
  const hours = w.context.releasedAt ? Math.round(((w.context.endsAt - w.context.releasedAt) / 3600) * 10) / 10 : 0;
  const head = `#${w.number} ran ${hits.length ? '' : 'clean '}for ${hours} h in production (${monitors.length} monitors, ${checks} checks, ${hits.length} hit${hits.length === 1 ? '' : 's'})`;
  if (!hits.length) return `${head}.`;
  const outcome = (h: store.HitRow): string => {
    const c = h.fixContext;
    if (h.fixState === 'merged') return `fixed by ${c?.pr?.url ?? 'its PR'}`;
    if (h.fixState === 'waiting_owner') return `fix waiting for you: ${c?.pr?.url ?? ''}`;
    if (c?.verdict === 'not_ours') return 'not this PR';
    if (c?.verdict === 'noise') return 'noise';
    return 'reported';
  };
  return `${head}: ${hits.map((h) => `${h.title} (${outcome(h)})`).join('; ')}.`;
}

export async function end(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = store.watchRow(d, data.watchId);
  if (!w) return;
  const state = store.moveIf(d, w.id, { type: 'window_over', at: d.ctx.now() });
  if (state === 'done') {
    const summary = summaryOf(d, must(d, w.id));
    store.patchWatch(d, w.id, { summary });
    store.notify(d, w.id, 'summary', summary);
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

// The connector's sign-in looked at, renewed through mcp-remote when it nears expiry; its state.
export async function checkSignin(d: WatchDeps, server: string): Promise<SigninState> {
  const before = store.signinOf(d, server).value;
  const spec = specOf(d.ctx, server);
  const connected = spec !== undefined && spec !== 'not_signed_in';
  const now = d.ctx.now();
  let state = before;
  const go = (e: Parameters<typeof store.moveSigninRow>[2]) => {
    state = store.moveSigninRow(d, server, e);
  };
  if (!connected) {
    if (before !== 'not_connected') go({ type: 'disconnected' });
  } else {
    const exp = expiryOf(d.ctx, server);
    if (before === 'not_connected') go({ type: 'connected', expiresAt: exp });
    else if (before === 'needs_signin' && exp > now) go({ type: 'signed_in', expiresAt: exp });
    if ((state === 'ok' || state === 'expired') && exp && exp - now < REFRESH_AHEAD_S) {
      go({ type: 'due' });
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

// The step a watch goes on with after its need is resolved.
async function retryStep(d: WatchDeps, id: string): Promise<void> {
  const w = must(d, id);
  if (w.state === 'mapping') await d.jobs.add('watch-explore', { watchId: id }, { id: `explore-${id}-${Date.now()}` });
  else if (w.state === 'validating')
    await d.jobs.add('watch-validate', { watchId: id }, { id: `validate-${id}-${Date.now()}` });
  await afterMove(d, id);
}

export async function act(d: WatchDeps, input: ActInput): Promise<string> {
  const w = store.watchRow(d, input.id);
  if (!w) throw refuse(404, 'No such watch.');
  const by = input.by || 'the owner';
  const refused = (text: string): never => {
    throw refuse(409, text);
  };
  switch (input.action) {
    case 'stop': {
      if (!store.moveIf(d, w.id, { type: 'stop', by })) refused('It is already over.');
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
      if (!['watching', 'hit', 'fixing'].includes(w.state)) refused('It checks once it is in production.');
      await d.jobs.add('watch-tick', { watchId: w.id }, { id: `check-${w.id}-${Date.now()}` });
      store.log(d, w.id, by, 'asked for a check now');
      return 'Checking now.';
    }
    case 'confirm': {
      if (!w.config || !store.moveIf(d, w.id, { type: 'confirmed' })) refused('Nothing to confirm.');
      const config: RepoConfig = { ...(w.config as RepoConfig), confirmed: true };
      store.saveRepo(d.ctx, w.repo, config);
      store.patchWatch(d, w.id, { config });
      store.log(d, w.id, by, `confirmed ${w.repo}'s setup`);
      await afterMove(d, w.id);
      return `Saved ${w.repo}'s setup.`;
    }
    case 'answer': {
      store.patchWatch(d, w.id, { answer: input.text });
      if (!store.moveIf(d, w.id, { type: 'answered' })) refused('It is not waiting for that.');
      store.log(d, w.id, by, 'said how they check production');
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
    case 'decline': {
      const hit = store.hitRow(d, input.hit);
      if (hit?.watchId !== w.id || !hit.fixState) throw refuse(404, 'No such fix.');
      try {
        store.moveFixRow(d, hit.id, input.action === 'merge' ? { type: 'merge', by } : { type: 'decline', by });
      } catch {
        refused('That fix is not waiting for you any more.');
      }
      store.log(
        d,
        w.id,
        by,
        `${input.action === 'merge' ? 'merged' : 'declined'} ${hit.fixContext?.pr?.url ?? 'the fix'}`,
      );
      if (input.action === 'merge') {
        await d.jobs.add(
          'watch-merge',
          { watchId: w.id, hitId: hit.id },
          { id: `merge-${safeId(hit.id)}-${Date.now()}` },
        );
        return 'Merging.';
      }
      store.moveIf(d, w.id, { type: 'fix_over' });
      await schedule(d, w.id);
      return 'Left it unmerged.';
    }
  }
}
