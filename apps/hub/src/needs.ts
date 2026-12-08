// What needs the owner's decision or a fix, most urgent first.
import { adapter } from '@agentlab/core/chat-apps';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { RESUME_WORDS, type NoticeActor } from '@agentlab/core/docket';
import type { Usage } from '@agentlab/core/host';
import { gb } from '@agentlab/core/storage';
import type { JobView } from '@agentlab/core/jobs';
import type { NeedActor, NeedBadge } from '@agentlab/core/inbox';
import type { NeedKind, WatchView } from '@agentlab/core/watch';
import type { DecisionRow } from '@agentlab/platform/companion';
import { isHostAgent, owners } from './cluster.ts';
import { mineCompanion, shown, type Ctx } from './ctx.ts';
import { healthy, stackLabel, uptime } from './domains.ts';
import { epoch, link, now, post, type Button, type PostButton } from './shapes.ts';
import type { Reregister } from './notify/settings.ts';
import type { Companion } from './store/companions.ts';
import type { DocketNeeds } from './upstream/docket.ts';
import type { Snapshot } from './upstream/host.ts';
import { watcherAlive } from './upstream/host.ts';
import type { Summary } from './upstream/agents.ts';

export const DAY = 86400;
export const T3_WAIT_WARN_H = 6; // past the updater's own wait, after which it restarts T3 anyway
export type Tone = 'bad' | 'warn' | 'info';
const TONE_ORDER: Record<Tone, number> = { bad: 0, warn: 1, info: 2 };
const WAITING_LABEL: Record<string, string> = {
  approval: 'Approve a change',
  send: 'Send the reply',
  login: 'Send a login',
  answer: 'Answer a question',
};
const WAITING_ICON: Record<string, string> = { approval: 'alert', send: 'send', login: 'key', answer: 'chat' };
// a resumable run's Needs-you row: when it ended ("netzero's run stopped after its plan was approved")
const RESUMED: Record<keyof typeof RESUME_WORDS, string> = {
  plan: 'with its plan made',
  approved: 'after its plan was approved',
  review: 'with its PR in review',
};
const DECIDED_HERE = new Set(['approval', 'send', 'login']); // the companion page's Approvals take these

export interface ShownDecision extends DecisionRow {
  avatar: string;
}

export interface NeedItem {
  key: string; // the same across reloads and devices: what a row put off or opened is known by
  tone: Tone;
  icon: string;
  badge: NeedBadge;
  actor: NeedActor | null;
  ref: string; // the issue's or PR's identifier before the title ('' : none)
  title: string;
  detail: string;
  since: number | null;
  actions: Button[];
  dismiss: PostButton | null;
  notice: NeedNotice | null;
  count: number; // how many things waiting on the owner it stands for; 0 for what is worth a look but waits on no one
  to: string | null; // where its row opens
  who: string; // the person it keeps waiting ('' when only the owner)
  companion: { name: string; display: string; app: string } | null;
  decisions?: ShownDecision[];
}

interface NeedNotice {
  id: number;
  read: boolean;
}

type Need = [about: string, item: NeedItem];

interface ItemOptions {
  key?: string; // '' or none: the title
  badge?: NeedBadge;
  actor?: NeedActor | null;
  ref?: string;
  dismiss?: PostButton | null;
  notice?: NeedNotice | null;
  since?: number | null;
  count?: number;
  to?: string | null;
  who?: string;
  companion?: Companion;
}

const agentActor = (agent: string): NeedActor => ({ kind: 'agent', name: agent, avatar: '', agent, app: '' });

const companionActor = (c: Companion): NeedActor => ({
  kind: 'companion',
  name: c.display,
  avatar: '',
  agent: c.profile,
  app: c.app,
});

// `about` is the display key the item concerns: it is dropped when that key is hidden.
function item(
  about: string,
  tone: Tone,
  icon: string,
  title: string,
  detail: string,
  actions: Button[] = [],
  o: ItemOptions = {},
): Need {
  const c = o.companion;
  return [
    about,
    {
      key: o.key || title,
      tone,
      icon,
      badge: o.badge ?? '',
      actor: o.actor === undefined ? (c ? companionActor(c) : null) : o.actor,
      ref: o.ref ?? '',
      title,
      detail,
      since: o.since ?? null,
      actions,
      dismiss: o.dismiss ?? null,
      notice: o.notice ?? null,
      count: o.count ?? 0,
      to: o.to ?? null,
      who: o.who ?? '',
      companion: c ? { name: c.name, display: c.display, app: c.app } : null,
    },
  ];
}

// Requests and drafts waiting on the owner's OK with no task of their own; only the owner sees them.
function loose(ctx: Ctx, c: Companion): number {
  return mineCompanion(ctx, c.name) ? c.asks : 0;
}

// What waits on the owner at a companion: its tasks waiting on them, and its loose decisions.
export function waiting(ctx: Ctx, c: Companion): number {
  return c.tasks.filter((t) => t.status === 'waiting').length + loose(ctx, c);
}

function down(c: Companion): boolean {
  return c.state !== 'live' && c.state !== 'unconfigured';
}

// Each of the viewer's own agents: how many T3 chats ask them something, and where to answer.
export type Asking = Map<string, [number, string]>;

function* asking(chats: Asking): Generator<Need> {
  for (const [name, [n, chat]] of chats) {
    if (!n) continue;
    const title = `${name}: ${n} chat${n > 1 ? 's' : ''} asking you`;
    const why = 'T3 waits for your answer or approval.';
    yield item(`profile.${name}`, 'warn', 'chat', title, why, [link('Open T3', chat, 'arrow', true)], {
      badge: 'question',
      actor: agentActor(name),
      count: n,
      to: chat,
    });
  }
}

// The decisions waiting at the viewer's own companion (one being acted on too: it still counts), else none.
function openDecisions(ctx: Ctx, c: Companion): DecisionRow[] {
  return mineCompanion(ctx, c.name) && shown(ctx, 'companion.approvals') ? c.decisions : [];
}

// A counted item with the decisions it stands for, each its own row in the inbox (the count stays the item's), each
// with the picture of whom it is for or from ('' when none).
function withDecisions(need: Need, decisions: DecisionRow[], faces: Map<string, string>): Need {
  if (decisions.length) need[1].decisions = decisions.map((d) => ({ ...d, avatar: faces.get(d.who) ?? '' }));
  return need;
}

function* companionNeeds(ctx: Ctx, comps: Companion[]): Generator<Need> {
  for (const c of comps) {
    const nice = c.display;
    const about = `companion.${c.name}`;
    const app = c.app_name;
    if (c.state === 'unconfigured') {
      const made = adapter(c.app).words.made;
      const why = `Its ${app} ${made} or secrets are missing. Your agent can set it up: ask it in T3.`;
      const settings = link('Secrets', `${c.url}#secrets`, 'key');
      yield item(about, 'info', 'bot', `${nice} is not set up yet`, why, [settings], { to: settings.href });
    } else if (down(c)) {
      const apps = c.apps.filter((a) => a.state === 'down').map((a) => a.name);
      const where = c.state === 'offline' ? 'offline' : `disconnected from ${apps.join(' and ') || app}`;
      const restart = post('Restart', `/api/companions/${c.name}/restart`, 'power');
      yield item(about, 'bad', 'bot', `${nice} is ${where}`, 'It cannot take or finish tasks.', [restart], {
        badge: 'failed',
        since: c.heartbeat.at ?? null,
        count: 1,
        to: c.url,
        companion: c,
      });
    } else {
      for (const a of c.apps) {
        const channels = link('Channels', `${c.url}#channels`, 'chat');
        if (a.state === 'needs_setup') {
          const why = `It works on its other apps meanwhile (${a.detail}).`;
          yield item(about, 'info', 'bot', `${nice} waits for its ${a.name} setup`, why, [channels], {
            to: channels.href,
          });
        } else if (a.state === 'pairing') {
          const why = `Open your ${a.name} bot and press Start: until then it cannot write to you there.`;
          yield item(about, 'info', 'bot', `${nice} waits for you on ${a.name}`, why, [channels], {
            to: channels.href,
          });
        }
      }
    }
    const decisions = openDecisions(ctx, c);
    const faces = new Map((c.heartbeat.people ?? []).map((p) => [p.name, p.avatar || '']));
    for (const t of c.tasks) {
      if (t.status !== 'waiting') continue;
      const by = t.kind === 'errand' ? 'for' : 'started by';
      const who = t.requester ? ` · ${by} ${t.requester}` : '';
      const title = `${WAITING_LABEL[t.waiting] ?? 'Needs you'}: ${t.title}`;
      const openSlack = t.slack ? [link(`Open in ${app}`, t.slack, c.app, true)] : [];
      // approvals, replies and logins are decided on the companion's page; a question still needs the chat
      const here = DECIDED_HERE.has(t.waiting) ? [link('Decide here', `${c.url}#work`, 'check')] : [];
      yield withDecisions(
        item(about, 'warn', WAITING_ICON[t.waiting] ?? 'alert', title, `${nice}${who}`, [...here, ...openSlack], {
          badge: t.waiting === 'answer' ? 'question' : '',
          since: epoch(t.started),
          count: 1,
          to: `${c.url}#work`,
          who: t.requester,
          companion: c,
        }),
        decisions.filter((d) => d.task === t.id),
        faces,
      );
    }
    const n = loose(ctx, c);
    if (n) {
      const title = `${nice}: ${n} request${n > 1 ? 's' : ''} for your OK`;
      const decide = link('Decide here', `${c.url}#work`, 'check');
      const why = 'Requests and drafts with no task of their own.';
      yield withDecisions(
        item(about, 'warn', 'alert', title, why, [decide], { count: n, to: decide.href, companion: c }),
        decisions.filter((d) => !d.task),
        faces,
      );
    }
    const waitingTasks = new Set(c.tasks.filter((t) => t.status === 'waiting').map((t) => t.id));
    const ahead = decisions.filter((d) => d.task && !waitingTasks.has(d.task));
    if (ahead.length) {
      // its task is not marked waiting yet: shown, not counted, until the companion catches up
      const why = 'Its task is not marked as waiting yet.';
      const decide = link('Decide here', `${c.url}#work`, 'check');
      const title = `${nice}: ${ahead.length} more for your OK`;
      yield withDecisions(
        item(about, 'warn', 'alert', title, why, [decide], { to: decide.href, companion: c }),
        ahead,
        faces,
      );
    }
  }
}

export interface Disk {
  size: number;
  used: number;
  avail: number;
}

function* full(disk: Disk, about: string, title: string, budget = false): Generator<Need> {
  const pct = (100 * disk.used) / disk.size;
  if (pct < 80) return;
  const gib = (n: number, digits: number) => `${(n / 2 ** 30).toFixed(digits)} GB`;
  const detail = budget
    ? `${gib(disk.used, 0)} of ${gib(disk.size, 0)} used.`
    : `${gib(disk.avail, 1)} left of ${gib(disk.size, 0)}.`;
  const actions = [post('Clean up now', '/api/storage/cleanup', 'broom'), link('Storage', '/storage', 'arrow')];
  yield item(
    about,
    pct >= (budget ? 95 : 90) ? 'bad' : 'warn',
    'disk',
    `${title} ${pct.toFixed(0)}% full`,
    detail,
    actions,
    {
      count: 1,
      to: '/storage',
    },
  );
}

export function peopleDisks(usage: Usage | null): Map<string, Disk | null> {
  return new Map(Object.entries(usage?.people ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
}

// agentlab's one disk budget as a disk, once the watcher measured it: the figure the Storage page leads with.
export function budgetDisk(usage: Usage | null): Disk | null {
  const b = usage?.budget;
  return b ? { size: b.budget, used: b.used, avail: Math.max(0, b.budget - b.used) } : null;
}

// What admins are alerted about: the budget once it is measured, else (shared) the agents' pool.
function adminDisk(ctx: Ctx, usage: Usage | null): Disk | null | undefined {
  return budgetDisk(usage) ?? (ctx.cluster.storage.mode === 'shared' ? usage?.pool : undefined);
}

function* storage(ctx: Ctx, usage: Usage | null): Generator<Need> {
  if (!usage) return;
  const admin = adminDisk(ctx, usage);
  const budget = Boolean(usage.budget);
  if (admin) yield* full(admin, 'storage.manage', budget ? 'Disk budget' : 'Agents pool', budget);
  const wsl = usage.budget?.wsl;
  if (wsl && wsl.level !== 'ok') {
    const actions = [post('Clean up now', '/api/storage/cleanup', 'broom'), link('Storage', '/storage', 'arrow')];
    const detail = `${gb(wsl.free)} left of ${gb(wsl.size)}. Docker images and logs outside the pool fill it too.`;
    const tone = wsl.level === 'block' ? 'bad' : 'warn';
    yield item('storage.manage', tone, 'disk', `WSL disk ${Math.round(wsl.pct)}% full`, detail, actions, {
      count: 1,
      to: '/storage',
    });
  }
  if (ctx.cluster.storage.mode === 'shared') return;
  const disks = peopleDisks(usage);
  for (const email of owners(ctx.cluster).keys()) {
    const disk = disks.get(email);
    const about = `person.${email}`;
    const whose = email === ctx.viewer.email ? 'Your disk' : `${email}'s disk`;
    if (disk) yield* full(disk, about, whose);
    else {
      const why = 'Their agents cannot start without it (agentlab-disks.service mounts it).';
      yield item(about, 'bad', 'disk', `${whose} is not mounted`, why);
    }
  }
}

function* watcher(snapshot: Snapshot): Generator<Need> {
  if (!watcherAlive(snapshot)) {
    const why = 'Storage numbers, secret changes and restarts wait for it (systemd agentlab-watch).';
    yield item('page.services', 'bad', 'clock', 'This machine’s watcher is not running', why);
  }
}

// A container of the stack runs and (re)started after `at`, so it has read the secrets written by then.
function startedAfter(snapshot: Snapshot, stack: string, at: number): boolean {
  const seen = snapshot.containers;
  const ups = seen.items.filter((r) => r.stack === stack).map(uptime);
  return ups.some((up) => up !== undefined && (seen.at || now()) - up > at);
}

// Secret changes that failed to apply in the last day and still have not: a restart that failed is fixed once that
// stack's container starts again. A container that doesn't exist yet reads the secret when it starts: pending, not a
// problem (the watcher says "applies when … starts"; its older events said "no running …").
export function* secretNeeds(snapshot: Snapshot): Generator<Need> {
  const events = snapshot.events.filter((e) => e.kind === 'secret').slice(0, 20);
  for (const e of events) {
    if (e.ok || now() - e.at >= DAY) continue;
    const failed = e.detail
      .split(' · ')
      .filter((p) => p.startsWith('✗ '))
      .map((p) => p.slice(2))
      .filter((f) => !f.startsWith('no running agentlab-'));
    const stacks = new Set(
      failed.flatMap((f) => [...f.matchAll(/restarting (agentlab-[\w-]+) failed/g)].map((m) => m[1] ?? '')),
    );
    const later = events
      .filter((x) => x.at > e.at)
      .map((x) => x.detail)
      .join(' ');
    const fixed = [...stacks].every((s) => startedAfter(snapshot, s, e.at) || later.includes(`✓ restarted ${s}`));
    if ((!failed.length && e.detail) || (stacks.size && fixed)) continue;
    const what = e.title.includes(' ') ? e.title.slice(0, e.title.lastIndexOf(' ')) : e.title;
    const todo = 'Restart its container from Services so it reads the new value, or save the secret again to retry.';
    const why = `${failed.join('; ') || 'It failed'}. ${todo}`;
    const actions = [link('Services', '/services', 'arrow'), link('Secrets', '/secrets', 'key')];
    yield item('page.secrets', 'bad', 'key', `Secret not applied: ${what}`, why, actions);
  }
}

function* containers(c: ClusterJson, snapshot: Snapshot): Generator<Need> {
  for (const r of snapshot.containers.items) {
    if (healthy(r)) continue;
    const title = `${r.service} is ${r.status || r.state}`;
    yield item('page.services', 'bad', 'power', title, stackLabel(c, r.stack || 'other'), [
      link('Services', '/services', 'arrow'),
    ]);
  }
}

function* accountNeeds(c: ClusterJson, summaries: Map<string, Summary | null>): Generator<Need> {
  for (const [name, s] of summaries) {
    if (!s) continue;
    const a = s.accounts;
    const who = isHostAgent(c, name) ? 'The host agent' : name;
    const open = [link('Open', `/agents/${name}/accounts`, 'arrow')];
    if (!(a['claude']?.signedIn || a['codex']?.signedIn)) {
      const why = 'Sign in to Claude or Codex; the agent cannot work without one.';
      yield item(`profile.${name}`, 'warn', 'key', `${who} has no AI account`, why, open);
    } else if (!a['github']?.signedIn) {
      yield item(
        `profile.${name}`,
        'info',
        'github',
        `${who} is not signed in to GitHub`,
        'It cannot open pull requests until you do.',
        open,
      );
    }
  }
}

function* t3Updates(summaries: Map<string, Summary | null>): Generator<Need> {
  for (const [name, s] of summaries) {
    const w = s?.t3Update;
    if (!w || now() - w.since < T3_WAIT_WARN_H * 3600) continue;
    const hours = (now() - w.since) / 3600;
    const why =
      `It still runs ${w.running} after ${hours.toFixed(0)} h, past the automatic restart, so the updater ` +
      "may be down. Restarting the agent's container from Services also restarts T3.";
    yield item(
      `profile.${name}`,
      'warn',
      'clock',
      `${name}: T3 ${w.installed} is waiting to start`,
      why,
      [link('Services', '/services', 'arrow')],
      { since: w.since },
    );
  }
}

// The image tag of a held image reference, else the version as is.
function shortVersion(version: string): string {
  const named = version.split('@')[0] ?? version;
  return named.includes(':') ? named.slice(named.lastIndexOf(':') + 1) : named;
}

const sentence = (text: string | undefined): string => (text ? ` ${text.replace(/\.?$/, '.')}` : '');

// Updates held back on the cluster. Each rolled back after breaking a service is its own card (warn). The dependency
// job's holds and the test failures its last run on this machine found were not an upgrade's (flaky, or red without
// the upgrade too: bugs to fix)
// share one calm card (info), replaced by the next run's; a lone hold says its first error and opens with its log on
// Jobs. They wait on no one.
function* heldUpdates(snapshot: Snapshot): Generator<Need> {
  const label = (name: string, version: string): string =>
    `${name.includes(':') ? name.slice(name.indexOf(':') + 1) : name} ${shortVersion(version)}`;
  for (const h of snapshot.held.filter((x) => x.rolledBack)) {
    const why = `It broke on ${h.check} after the update, so the version before it runs again.${sentence(h.error)}`;
    yield item('page.manage', 'warn', 'refresh', `Update held back: ${label(h.name, h.version)}`, why, [], {
      since: h.at / 1000,
      to: `/jobs?held=${encodeURIComponent(h.name)}`,
    });
  }
  const held = snapshot.held.filter((x) => !x.rolledBack);
  const flakes = snapshot.depsRun?.flakes ?? [];
  if (!held.length && !flakes.length) return;
  const retryAt = held.find((h) => h.retryAt)?.retryAt;
  const retry = `Tried again at the next dependency run${retryAt ? ` (${retryWords(retryAt)})` : ''} once agentlab is updated or a newer version is out.`;
  const [lone] = held;
  if (lone && held.length === 1 && !flakes.length) {
    yield item(
      'page.manage',
      'info',
      'refresh',
      `Update held back: ${label(lone.name, lone.version)}`,
      `Not taken.${sentence(lone.error)} ${retry}`,
      [],
      {
        since: lone.at / 1000,
        to: `/jobs?held=${encodeURIComponent(lone.name)}`,
      },
    );
    return;
  }
  const parts = [
    held.length && `${held.length} update${held.length === 1 ? '' : 's'} held back`,
    flakes.length && `${flakes.length} flaky check${flakes.length === 1 ? '' : 's'} to fix`,
  ].filter(Boolean);
  const holds = held.map((h) => `${label(h.name, h.version)}:${sentence(h.error) || ' not taken.'}`);
  const bugs = flakes.map(
    (f) =>
      `${f.job} ${f.kind === 'base' ? 'fails on this machine without the upgrade too' : 'failed once and passed when run again'}`,
  );
  const why = [
    ...holds,
    held.length ? retry : '',
    bugs.length
      ? `Tested on this machine. Not the upgrades' fault, so they were taken; fix these: ${bugs.join('; ')}.`
      : '',
  ];
  const since = Math.max(snapshot.depsRun?.at ?? 0, ...held.map((h) => h.at)) / 1000;
  yield item('page.manage', 'info', 'refresh', `Dependencies: ${parts.join(', ')}`, why.filter(Boolean).join(' '), [], {
    since,
    to: '/jobs',
  });
}

// "in 14 hours", "in 40 minutes": the same in every viewer's time zone
export function retryWords(at: number, now = Date.now()): string {
  const min = Math.max(1, Math.round((at - now) / 60_000));
  if (min < 60) return `in ${min} minute${min === 1 ? '' : 's'}`;
  const h = Math.round(min / 60);
  return `in ${h} hour${h === 1 ? '' : 's'}`;
}

// An agent's CLI releases the tools updater rolled back: the version before runs until a newer one is out.
function* toolsHeld(summaries: Map<string, Summary | null>): Generator<Need> {
  for (const [name, s] of summaries) {
    for (const h of s?.toolsHeld ?? []) {
      const back = h.previous ? `, so ${h.previous} runs again` : '';
      const why = `It failed its ${h.check} check after the update${back}. A newer release is tried when one is out.`;
      yield item(`own.${name}`, 'info', 'refresh', `${name}: ${h.label} ${h.version} held back`, why, [], {
        since: h.at / 1000,
      });
    }
  }
}

// An agent's code index, as one item at most: paused (a missing program), or how many projects could not be indexed;
// which ones and why are rows on its Sign-ins page. It goes once indexing works again.
function* codeIndexNeeds(summaries: Map<string, Summary | null>): Generator<Need> {
  for (const [name, s] of summaries) {
    const a = s?.codeIndex?.attention;
    if (!a) continue;
    const to = `/agents/${name}/accounts`;
    yield item(`own.${name}`, 'warn', 'search', `${name}: ${a.title}`, a.detail, [link('Open', to, 'arrow')], { to });
  }
}

// Who a Docket notice or ask is from, as a row's avatar shows them (null: Docket itself, the row leads with its glyph).
function docketActor(a: NoticeActor): NeedActor | null {
  if (a.kind === 'docket') return null;
  if (a.kind === 'person') return { kind: 'person', name: a.name, avatar: '', agent: '', app: '' };
  return a.companion
    ? { kind: 'companion', name: a.companion, avatar: '', agent: a.agent, app: '' }
    : agentActor(a.agent);
}

type DocketAsk = DocketNeeds['asks'][number];

// What a run asks its owner, in one line: "Leafy asks: merge example/app#42?"
const ASKED: Record<DocketAsk['kind'], [badge: NeedBadge, line: (who: string, a: DocketAsk) => string]> = {
  plan: ['plan', (who) => `${who}’s plan is ready to approve`],
  merge: ['merge', (who, a) => `${who} asks: merge ${a.pr ? `${a.pr.repo}#${a.pr.number}` : 'its pull request'}?`],
  start: ['start', (who, a) => `${who} asks to start${a.text ? `: ${a.text}` : ''}`],
  question: ['question', (who, a) => `${who} asks: ${a.text}`],
  stop: ['question', (who, a) => `${who} asks to stop${a.text ? `: ${a.text}` : ''}`],
  stalled: ['question', (who) => `${who}’s chat went quiet: nudge it or stop it`],
};

type DocketNotice = DocketNeeds['notices'][number];

// What a notice says happened, in one line: "Sara commented: Can you check Safari?"
function noticeLine(n: DocketNotice): [badge: NeedBadge, line: string] {
  const said = n.excerpt ? `: ${n.excerpt}` : '';
  switch (n.kind) {
    case 'mention':
      return ['mention', `${n.by} mentioned you${said}`];
    case 'reply':
      return ['comment', `${n.by} commented${said}`];
    case 'assigned':
      return ['assigned', `Assigned to you by ${n.by}`];
    case 'invite':
      return ['invite', `${n.by} added you to the board`];
    case 'status':
      return n.canceled ? ['canceled', `${n.by} canceled it`] : ['done', `${n.by} marked it done`];
    case 'ask':
      return ['question', `${n.by} waits on you`];
  }
}

// Docket's rows for the viewer, one per thing: each issue waiting on their OK, each run stuck, failed or to resume
// (counted, or failures), and each notice (worth a look), as Docket sent them.
function* docketNeeds(d: DocketNeeds | null): Generator<Need> {
  if (!d) return;
  for (const a of d.asks) {
    const [badge, line] = ASKED[a.kind];
    yield item('overview.needs', 'warn', 'alert', a.title, line(a.by.companion || a.by.name, a), [], {
      key: `docket:ask:${a.issue}`,
      badge,
      actor: docketActor(a.by),
      ref: a.issue,
      count: 1,
      since: a.at / 1000,
      to: `/docket/${a.issue}#ask`,
    });
  }
  for (const s of d.stuck) {
    yield item(
      'overview.needs',
      'bad',
      'alert',
      s.title,
      `${s.agent}’s run hasn’t started: open it and try again`,
      [],
      {
        key: `docket:stuck:${s.issue}`,
        badge: 'failed',
        actor: agentActor(s.agent),
        ref: s.issue,
        count: 1,
        since: s.at / 1000,
        to: `/docket/${s.issue}`,
      },
    );
  }
  for (const r of d.resumes) {
    const body = { issue: r.issue };
    const resume = {
      ...post(`Resume · ${RESUME_WORDS[r.kind]}`, '/api/docket/resume', 'refresh'),
      body,
      primary: true,
    };
    yield item('overview.needs', 'warn', 'alert', r.title, `${r.agent}’s run ${r.stage} ${RESUMED[r.kind]}`, [resume], {
      key: `docket:resume:${r.issue}`,
      badge: r.kind === 'review' ? 'review' : r.stage === 'failed' ? 'failed' : 'plan',
      actor: agentActor(r.agent),
      ref: r.issue,
      dismiss: { ...post('Dismiss', '/api/docket/dismiss-resume', 'close'), body },
      count: 1,
      since: r.at / 1000,
      to: `/docket/${r.issue}`,
    });
  }
  for (const f of d.failed) {
    const retry = { ...post('Retry', '/api/docket/retry-job', 'refresh'), body: { issue: f.issue, job: f.job } };
    yield item('overview.needs', 'bad', 'alert', f.title, `${f.what} failed: ${f.reason}`, [retry], {
      key: `docket:failed:${f.job}`,
      badge: 'failed',
      actor: agentActor(f.agent),
      ref: f.issue,
      since: f.at / 1000,
      to: `/docket/${f.issue}`,
    });
  }
  for (const n of d.notices) {
    const [badge, line] = noticeLine(n);
    const at = n.issue ? `/docket/${n.issue}${n.comment ? `#comment-${n.comment}` : ''}` : `/docket/${n.board}`;
    yield item('overview.needs', 'info', 'bell', n.title, line, [], {
      key: `docket:notice:${n.id}`,
      badge,
      actor: docketActor(n.actor),
      ref: n.issue || n.board,
      notice: { id: n.id, read: n.read },
      dismiss: { ...post('Dismiss', '/api/docket/dismiss-notice', 'close'), body: { notice: n.id } },
      since: n.at / 1000,
      to: at,
    });
  }
}

// Background work of the viewer's own stacks that ran out of tries, each with why and a way to retry it.
export interface FailedJobs {
  agents: Map<string, JobView[]>; // each of the viewer's own agents'
  host: JobView[]; // the host's (admins)
  asks: [string, JobView][]; // the hub's asks to the viewer's own companions: [companion, job]
  companions: [string, JobView][]; // the viewer's own companions' own jobs (reviews, turns, sends): [companion, job]
}

// The job's detail on the Jobs page (web lib/jobs.ts jobKey).
function jobLink(source: string, j: JobView): string {
  return `/jobs?state=failed&job=${encodeURIComponent(`${source}|${j.queue}|${j.id}`)}`;
}

// Retry and Dismiss of one failed job: both are posted to `base` + /retry or /dismiss with the same body.
function again(base: string, body: Record<string, string>): Button[] {
  const retry = post('Retry', `${base}/retry`, 'refresh');
  retry.body = body;
  const dismiss = post('Dismiss', `${base}/dismiss`, 'close');
  dismiss.body = body;
  return [retry, dismiss];
}

function* failedJobs(f: FailedJobs, comps: Companion[]): Generator<Need> {
  for (const [agent, list] of f.agents) {
    for (const j of list) {
      yield item(
        `own.${agent}`,
        'bad',
        'alert',
        `${agent}: ${j.title} failed`,
        j.failedReason ?? 'It ran out of tries.',
        again(`/api/agents/${agent}/jobs`, { queue: j.queue, id: j.id }),
        {
          badge: 'failed',
          actor: agentActor(agent),
          since: (j.finishedAt ?? j.createdAt) / 1000,
          to: jobLink(`agent:${agent}`, j),
        },
      );
    }
  }
  for (const j of f.host) {
    const buttons = again('/api/host/jobs', { queue: j.queue, id: j.id });
    yield item('page.manage', 'bad', 'alert', `${j.title} failed`, j.failedReason ?? 'It ran out of tries.', buttons, {
      since: (j.finishedAt ?? j.createdAt) / 1000,
      to: jobLink('host', j),
    });
  }
  for (const [name, j] of f.asks) {
    const c = comps.find((x) => x.name === name);
    const buttons = again(`/api/companions/${name}/asks`, { id: j.id });
    const why = `${c?.display ?? name} could not take it: ${j.failedReason ?? 'it ran out of tries'}.`;
    yield item(`companion.${name}`, 'bad', 'alert', `${j.title} did not go through`, why, buttons, {
      badge: 'failed',
      since: (j.finishedAt ?? j.createdAt) / 1000,
      ...(c ? { companion: c, to: c.url } : {}),
    });
  }
  for (const [name, j] of f.companions) {
    const c = comps.find((x) => x.name === name);
    const buttons = again(`/api/companions/${name}/jobs`, { queue: j.queue, id: j.id });
    const title = `${c?.display ?? name}: ${j.title} failed`;
    yield item(`companion.${name}`, 'bad', 'alert', title, j.failedReason ?? 'It ran out of tries.', buttons, {
      badge: 'failed',
      since: (j.finishedAt ?? j.createdAt) / 1000,
      ...(c ? { companion: c, to: c.url } : {}),
    });
  }
}

// What each of the owner's PR watches asks of them (their agents' only): a need, or a fix ready to merge. The words
// stay counts and the PR's own title: a watch's evidence is on its card.
const WATCH_NEED: Record<NeedKind, (w: WatchView) => [title: string, detail: string]> = {
  confirm: (w) => [
    `Allow #${w.number}’s watch?`,
    w.asks.length
      ? `It calls ${w.asks.map((a) => `${a.server}/${a.tool}`).join(', ')}, which isn’t marked read-only. It waits for you.`
      : `Its checks will read ${w.plan.reads.join(', ') || 'GitHub'} with read-only tools. It waits for you.`,
  ],
  signin: (w) => [
    `Sign in to ${w.need?.server || 'a connector'} again`,
    `#${w.number}’s checks are paused until you do.`,
  ],
  connect: (w) => [`Connect ${w.need?.server || 'a connector'}`, `#${w.number}’s checks need it.`],
  no_signal: (w) => [
    `Tell me how you check #${w.number} in production`,
    `Nothing connected shows ${w.repo} in production.`,
  ],
  error: (w) => [`#${w.number}’s watch stopped on an error`, 'Open it to see why, and retry.'],
};

// A watch asks its owner twice over: held on a need, and for each fix ready to merge; each is one Needs-you row.
const heldOnNeed = (w: WatchView) => w.state === 'needs_you' && Boolean(w.need);
const fixesToMerge = (w: WatchView) => w.hits.filter((h) => h.fix?.state === 'waiting_owner');

// How many asks the watches put to their owner, as Needs you lists them.
export function watchAsks(watches: readonly WatchView[]): number {
  return watches.reduce((n, w) => n + (heldOnNeed(w) ? 1 : 0) + fixesToMerge(w).length, 0);
}

function* watchNeeds(watches: Map<string, WatchView[]>): Generator<Need> {
  for (const [agent, list] of watches) {
    const open = link('Open', `/agents/${agent}#watches`, 'arrow');
    for (const w of list) {
      if (heldOnNeed(w) && w.need) {
        const [title, detail] = WATCH_NEED[w.need.kind](w);
        yield item(`own.${agent}`, 'warn', 'eye', title, detail, [open], {
          badge: 'question',
          actor: agentActor(agent),
          count: 1,
          to: open.href,
          since: w.created,
        });
      }
      for (const h of fixesToMerge(w)) {
        if (!h.fix) continue;
        const fix = h.fix.pr ? `${w.repo}#${h.fix.pr.number}` : 'its fix';
        yield item(`own.${agent}`, 'warn', 'branch', w.title, `${agent} asks: merge ${fix}?`, [open], {
          key: `watch:fix:${w.repo}#${w.number}:${h.fix.pr?.number ?? ''}`,
          badge: 'merge',
          actor: agentActor(agent),
          ref: `${w.repo}#${w.number}`,
          count: 1,
          to: open.href,
          since: h.last,
        });
      }
    }
  }
}

// The viewer's iPhone that Bark has no push token for: their pushes are held until they add the server again.
function* phone(mark: Reregister | null): Generator<Need> {
  if (!mark) return;
  const why = 'Bark lost its push token. Allow notifications in Bark, then add this server again.';
  const open = link('Notifications', '/notifications', 'arrow');
  yield item('page.notifications', 'warn', 'bell', 'iPhone pushes on hold', why, [open], {
    count: 1,
    since: mark.at,
    to: open.href,
  });
}

export interface NeedSources {
  summaries: Map<string, Summary | null>;
  comps: Companion[];
  chats: Asking;
  snapshot: Snapshot;
  docket: DocketNeeds | null;
  failed: FailedJobs;
  phone: Reregister | null;
  watches: Map<string, WatchView[]>; // the viewer's own agents' PR watches
}

export function needs(ctx: Ctx, s: NeedSources): NeedItem[] {
  const all = [
    ...asking(s.chats),
    ...companionNeeds(ctx, s.comps),
    ...storage(ctx, s.snapshot.usage),
    ...watcher(s.snapshot),
    ...secretNeeds(s.snapshot),
    ...containers(ctx.cluster, s.snapshot),
    ...accountNeeds(ctx.cluster, s.summaries),
    ...t3Updates(s.summaries),
    ...toolsHeld(s.summaries),
    ...codeIndexNeeds(s.summaries),
    ...heldUpdates(s.snapshot),
    ...docketNeeds(s.docket),
    ...failedJobs(s.failed, s.comps),
    ...watchNeeds(s.watches),
    ...phone(s.phone),
  ];
  return all
    .filter(([about]) => shown(ctx, about))
    .map(([, i]) => i)
    .sort((a, b) => TONE_ORDER[a.tone] - TONE_ORDER[b.tone]);
}

// The one "needs you" number (menu, phone title, Overview headline): companion tasks and requests waiting on the owner,
// T3 chats asking them, companions down, disks filling, Docket issues waiting on them and their PR watches' asks: the
// counted items `needs` lists, from the cheap sources only (each own agent's watch asks are its kept count).
export function count(
  ctx: Ctx,
  comps: Companion[],
  chats: Asking,
  usage: Usage | null,
  docket: DocketNeeds | null,
  watchAsks: Map<string, number>,
): number {
  const asks = comps.reduce((a, c) => a + waiting(ctx, c), 0) + [...chats.values()].reduce((a, [n]) => a + n, 0);
  const downs = comps.filter(down).length;
  const disks: [Disk | null | undefined, string][] = [[adminDisk(ctx, usage), 'storage.manage']];
  if (ctx.cluster.storage.mode !== 'shared')
    for (const [email, d] of peopleDisks(usage)) disks.push([d, `person.${email}`]);
  const fullDisks = disks.filter(([d, about]) => d && d.used / d.size >= 0.8 && shown(ctx, about)).length;
  const watching = [...watchAsks].reduce((a, [agent, n]) => a + (shown(ctx, `own.${agent}`) ? n : 0), 0);
  const docketAsks = (docket?.asks.length ?? 0) + (docket?.stuck.length ?? 0) + (docket?.resumes.length ?? 0);
  return asks + downs + fullDisks + docketAsks + watching;
}
