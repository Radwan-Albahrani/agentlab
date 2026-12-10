// The watches' rows in runs.db and the machines they keep: every change of state goes through a machine's move (a move
// it does not allow throws), is saved with its context, and what a person did is logged on the watch with who.
import { and, desc, eq, isNull } from 'drizzle-orm';
import { partsOf } from '@agentlab/platform/auth/approval';
import type { NoticeButton, NoticeKind } from '@agentlab/core/watch';
import type { Ctx } from '@/entry/accounts/ctx.ts';
import type { Db } from '@/utils/database.ts';
import {
  watchChecks,
  watchClaims,
  watches,
  watchHits,
  watchNotices,
  watchReads,
  watchRepos,
  watchSignins,
  watchTools,
} from '@/accounts/db/index.ts';
import { signedApproval } from './approval.ts';
import {
  moveClaim,
  restoreClaim,
  type ClaimEvent,
  type ClaimState,
} from '@/features/watches/accounts/claim.machine.ts';
import {
  completeFix,
  freshFix,
  moveFix,
  restoreFix,
  type FixEvent,
  type FixState,
} from '@/features/watches/accounts/fix.machine.ts';
import {
  freshSignin,
  moveSignin,
  restoreSignin,
  type SigninEvent,
  type SigninState,
} from '@/features/watches/accounts/signin.machine.ts';
import { askKey, planSeen, type Ask, type RepoConfig, type Shown } from './spec.ts';
import {
  moveWatch,
  restoreWatch,
  watchState,
  type WatchEvent,
  type WatchSnapshot,
  type WatchState,
} from '@/features/watches/accounts/watch.machine.ts';

export type WatchRow = typeof watches.$inferSelect;
export type CheckRow = typeof watchChecks.$inferSelect;
export type ClaimRow = typeof watchClaims.$inferSelect;
export type HitRow = typeof watchHits.$inferSelect;

export interface Store {
  ctx: Ctx;
  db: Db;
}

const LOG_KEPT = 50;

export function watchRow(s: Store, id: string): WatchRow | undefined {
  return s.db.select().from(watches).where(eq(watches.id, id)).get();
}

export function allWatches(s: Store, limit = 30): WatchRow[] {
  return s.db.select().from(watches).orderBy(desc(watches.created)).limit(limit).all();
}

// Every watch in that state, however many there are.
export function watchesIn(s: Store, state: WatchState): WatchRow[] {
  return s.db.select().from(watches).where(eq(watches.state, state)).all();
}

// A hit as read from its row: its fix context complete, whatever shape it was saved in (every read of a hit goes here).
function completeHit(row: HitRow): HitRow {
  return row.fixContext ? { ...row, fixContext: completeFix(row.fixContext) } : row;
}

// Every hit whose fix is in that state, of any watch.
export function hitsWithFix(s: Store, state: FixState): HitRow[] {
  return s.db.select().from(watchHits).where(eq(watchHits.fixState, state)).all().map(completeHit);
}

export function snapshotOf(row: WatchRow): WatchSnapshot {
  return restoreWatch(row.state, row.context);
}

export function log(s: Store, id: string, by: string, what: string): void {
  const row = watchRow(s, id);
  if (!row) return;
  const kept = [...row.log, { at: s.ctx.now(), by, what }].slice(-LOG_KEPT);
  s.db.update(watches).set({ log: kept }).where(eq(watches.id, id)).run();
}

// The watch moved by `event`, saved; its new state. Throws when its state does not take the event.
export function move(s: Store, id: string, event: WatchEvent): WatchState {
  const row = watchRow(s, id);
  if (!row) throw new Error(`no watch ${id}`);
  const next = moveWatch(snapshotOf(row), event);
  const state = watchState(next);
  const left = row.state === 'needs_you' && state !== 'needs_you';
  const context = left ? { ...next.context, resumedAt: s.ctx.now() } : next.context;
  s.db.update(watches).set({ state, context, updated: s.ctx.now() }).where(eq(watches.id, id)).run();
  return state;
}

// The same, when the watch's state takes the event; undefined (and nothing saved) when it does not.
export function moveIf(s: Store, id: string, event: WatchEvent): WatchState | undefined {
  const row = watchRow(s, id);
  if (!row || !snapshotOf(row).can(event)) return undefined;
  return move(s, id, event);
}

export function patchWatch(s: Store, id: string, change: Partial<WatchRow>): void {
  s.db
    .update(watches)
    .set({ ...change, updated: s.ctx.now() })
    .where(eq(watches.id, id))
    .run();
}

// The watch's checks, oldest first.
export function checksOf(s: Store, watchId: string): CheckRow[] {
  return s.db.select().from(watchChecks).where(eq(watchChecks.watchId, watchId)).orderBy(watchChecks.at).all();
}

export function patchCheck(s: Store, id: string, change: Partial<CheckRow>): void {
  s.db.update(watchChecks).set(change).where(eq(watchChecks.id, id)).run();
}

export function claimsOf(s: Store, watchId: string): ClaimRow[] {
  return s.db.select().from(watchClaims).where(eq(watchClaims.watchId, watchId)).all();
}

export function moveClaimRow(s: Store, row: ClaimRow, event: ClaimEvent): ClaimState {
  const next = moveClaim(restoreClaim(row.state, row.context), event);
  const state = next.value;
  s.db.update(watchClaims).set({ state, context: next.context }).where(eq(watchClaims.id, row.id)).run();
  return state;
}

export function hitsOf(s: Store, watchId: string): HitRow[] {
  return s.db.select().from(watchHits).where(eq(watchHits.watchId, watchId)).all().map(completeHit);
}

export function hitRow(s: Store, id: string): HitRow | undefined {
  const row = s.db.select().from(watchHits).where(eq(watchHits.id, id)).get();
  return row && completeHit(row);
}

// Whether the hit's fix takes that event now.
export function fixCan(row: HitRow, event: FixEvent): boolean {
  if (!row.fixState || !row.fixContext) return false;
  return restoreFix(row.fixState, row.fixContext).can(event);
}

// The hit's fix moved (a fresh one, in triage, when it had none), saved; its new state.
export function moveFixRow(s: Store, id: string, event: FixEvent): FixState {
  const row = hitRow(s, id);
  if (!row) throw new Error(`no hit ${id}`);
  const from = row.fixState && row.fixContext ? restoreFix(row.fixState, row.fixContext) : freshFix();
  const next = moveFix(from, event);
  const state = next.value;
  s.db.update(watchHits).set({ fixState: state, fixContext: next.context }).where(eq(watchHits.id, id)).run();
  return state;
}

export function startFix(s: Store, id: string): void {
  const fresh = freshFix();
  s.db
    .update(watchHits)
    .set({ woken: true, fixState: fresh.value, fixContext: fresh.context })
    .where(eq(watchHits.id, id))
    .run();
}

// The most severe first, then the oldest.
const bySeverity = (a: HitRow, b: HitRow) => Number(b.severe) - Number(a.severe) || a.first - b.first;

// The hits no wake has taken yet (no fix machine), waiting for the next wake.
export function queuedHits(s: Store, watchId: string): HitRow[] {
  return hitsOf(s, watchId)
    .filter((h) => !h.fixState)
    .sort(bySeverity);
}

// The hits a wake took and has not triaged yet.
export function triageHits(s: Store, watchId: string): HitRow[] {
  return hitsOf(s, watchId)
    .filter((h) => h.fixState === 'triage')
    .sort(bySeverity);
}

// The fix states that keep the watch in fixing: the fix PR is not merged, declined or failed yet.
const FIX_OPEN = new Set<FixState | null>([
  'drafting',
  'pr_open',
  'reviewed',
  'waiting_owner',
  'changes_asked',
  'merging',
  'merge_running',
]);

// Whether any fix of the watch is still in flight (each hit's fix has its own state).
export function fixesOpen(s: Store, watchId: string): boolean {
  return hitsOf(s, watchId).some((h) => FIX_OPEN.has(h.fixState));
}

// A fix ended: the watch leaves fixing only when no other fix is in flight.
export function fixOver(s: Store, watchId: string): void {
  moveIf(s, watchId, { type: 'fix_over', open: fixesOpen(s, watchId) });
}

// A colleague's PR taken as the fix that isn't confirmed or ended yet: its issue stays open until a check after the
// PR's release no longer sees it, so the window may not end while one is.
const ADOPTED_OPEN = new Set<FixState | null>([
  'pr_open',
  'waiting_owner',
  'changes_asked',
  'merging',
  'merge_running',
  'merged',
  'released',
]);
export function adoptedOpen(row: HitRow): boolean {
  return Boolean(row.fixContext?.adopted) && ADOPTED_OPEN.has(row.fixState);
}

// The hit whose fix a hit shows: its own, or the fix PR that covers it with others.
export function fixHolder(hits: HitRow[], hit: HitRow): HitRow {
  const by = hit.fixContext?.coveredBy;
  return (by && hits.find((h) => h.id === by)) || hit;
}

export function signinOf(s: Store, server: string) {
  const row = s.db.select().from(watchSignins).where(eq(watchSignins.server, server)).get();
  return row ? restoreSignin(row.state, row.context) : freshSignin();
}

export function moveSigninRow(s: Store, server: string, event: SigninEvent): SigninState {
  const next = moveSignin(signinOf(s, server), event);
  const state = next.value;
  const values = { server, state, context: next.context, updated: s.ctx.now() };
  s.db.insert(watchSignins).values(values).onConflictDoUpdate({ target: watchSignins.server, set: values }).run();
  return state;
}

export function signinRows(s: Store) {
  return s.db.select().from(watchSignins).all();
}

// A notice for the chat the watch was asked from (its companion carries it). A watch started in T3 or on the hub posts
// to no chat app: its card on the hub (and Needs you) and its T3 chat show it.
export function notify(s: Store, watchId: string, kind: NoticeKind, text: string, buttons: NoticeButton[] = []): void {
  const row = watchRow(s, watchId);
  if (!row?.called) return;
  const id = `${watchId}-${kind}-${Math.round(s.ctx.now() * 1000)}-${crypto.randomUUID().slice(0, 8)}`;
  s.db
    .insert(watchNotices)
    .values({ id, watchId, kind, text, called: row.called, buttons, created: s.ctx.now() })
    .run();
}

export function waitingNotices(s: Store) {
  return s.db.select().from(watchNotices).where(isNull(watchNotices.taken)).orderBy(watchNotices.created).all();
}

export function noticeTaken(s: Store, id: string): void {
  s.db
    .update(watchNotices)
    .set({ taken: s.ctx.now() })
    .where(and(eq(watchNotices.id, id), isNull(watchNotices.taken)))
    .run();
}

// What the owner approved for this repository before: its release signal and the exploration's notes.
export function repoConfig(s: Store, repo: string): RepoConfig | undefined {
  return s.db.select().from(watchRepos).where(eq(watchRepos.repo, repo)).get()?.config;
}

// Whether a row's signed Allow is read again as the owner's and showed this plan of this repository.
function allowed(s: Store, repo: string, approval: string, plan: Shown): boolean {
  const allow = signedApproval(s, approval);
  return (
    allow?.action === 'watch_confirm' && partsOf(allow.value).seen === planSeen(repo, plan.reads, plan.asks, plan.tools)
  );
}

// Whether the owner approved this exact call (the tool with these arguments) for this repository: its row's signed
// Allow is read again and must have shown this call, so a row written into runs.db any other way approves nothing.
export function approvedTool(s: Store, repo: string, a: Ask): boolean {
  const key = askKey(repo, a);
  const row = s.db.select().from(watchTools).where(eq(watchTools.key, key)).get();
  return Boolean(row && allowed(s, repo, row.approval, row.plan) && row.plan.asks.some((c) => askKey(repo, c) === key));
}

// The read tools of this connector the owner allowed this repository's checks to call, and when, read the same way;
// undefined when none was allowed (an Allow signed before the tools were listed is none).
export function approvedRead(s: Store, repo: string, server: string): { tools: string[]; at: number } | undefined {
  const row = s.db
    .select()
    .from(watchReads)
    .where(eq(watchReads.key, `${repo} ${server}`))
    .get();
  const tools = row?.plan.tools?.[server];
  return row && tools && row.plan.reads.includes(server) && allowed(s, repo, row.approval, row.plan)
    ? { tools, at: row.at }
    : undefined;
}

// The owner approved a watch's plan on its confirm: the connectors its checks read with their read tools, and the
// exact calls it asked for, each kept with their signed Allow and the whole plan it showed.
export function approve(s: Store, repo: string, plan: Shown, by: string, approval: string): void {
  const kept = { approval, plan, by, at: s.ctx.now() };
  for (const a of plan.asks) {
    s.db
      .insert(watchTools)
      .values({ key: askKey(repo, a), repo, server: a.server, tool: a.tool, args: a.args, ...kept })
      .onConflictDoUpdate({ target: watchTools.key, set: kept })
      .run();
  }
  for (const server of plan.reads) {
    s.db
      .insert(watchReads)
      .values({ key: `${repo} ${server}`, repo, server, ...kept })
      .onConflictDoUpdate({ target: watchReads.key, set: kept })
      .run();
  }
}

// The release signal that worked for a repository, for its next watches.
export function keepConfig(s: Store, repo: string, config: RepoConfig, by: string): void {
  const kept = { config, by, at: s.ctx.now() };
  s.db
    .insert(watchRepos)
    .values({ repo, ...kept })
    .onConflictDoUpdate({ target: watchRepos.repo, set: kept })
    .run();
}
