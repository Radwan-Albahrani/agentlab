// A companion's page and its tabs: its work (tasks, cases, ledgers), pull requests, polls, settings, secrets, routing.
import { appOfId } from '@agentlab/cluster';
import { policy, type Heartbeat } from '@agentlab/companion-store';
import { apps, companions } from '../cluster.ts';
import { mineCompanion, shown, type Ctx } from '../ctx.ts';
import {
  TASK_KINDS,
  TASK_OUTCOMES,
  type CaseShow,
  type Task,
  type TaskKind,
  type TaskOutcome,
} from '../db/companion.ts';
import type { Hub } from '../hub.ts';
import { waiting } from '../needs.ts';
import { epoch, now, text } from '../shapes.ts';
import { Refusal } from '../store/files.ts';
import type { AppLink, Companion } from '../store/companions.ts';
import { listensOn } from './channels.ts';
import type { View } from './common.ts';

type Json = Record<string, unknown>;

export const DAY = 86400;
export const LEDGER_SHOWN = 40; // the newest tasks the companion page carries whole (open ones always)
const OPEN = new Set(['working', 'waiting', 'paused']);
const BUSY = new Set(['queued', 'working', 'waiting', 'paused']); // paused: a usage limit T3 resumes from on its own
export const OUTCOMES = ['blocking', 'findings', 'clean', 'reviewing', 'failed', 'unreviewed', 'draft'] as const;
export type Outcome = (typeof OUTCOMES)[number];
const CASE_ITEM = [
  'seq',
  'kind',
  'state',
  'at',
  'to',
  'label',
  'text',
  'files',
  'private',
  'note',
  'action',
  'details',
  'side',
  'question',
  'where',
  'attachments',
  'history',
];

// Where a PR stands, one answer each: the page counts, filters and words its verdict by it.
export function outcome(p: Json): Outcome {
  const r = p['review'] as Json | null | undefined;
  if (!r) return p['draft'] ? 'draft' : 'unreviewed';
  if (BUSY.has(String(r['status']))) return 'reviewing';
  if (r['status'] !== 'done') return 'failed';
  const c = (r['counts'] ?? {}) as Record<string, number | undefined>;
  if (c['blocking'] || c['open_blocking']) return 'blocking';
  return c['findings'] || c['open'] ? 'findings' : 'clean';
}

// A companion's PR reviews at a glance: outcome counts and the batch under way; null when it reviews none.
export function reviewSummary(c: Companion): Json | null {
  const pulls = c.pulls;
  if (!pulls.length) return null;
  const counts: Record<string, number> = {};
  for (const p of pulls) counts[outcome(p)] = (counts[outcome(p)] ?? 0) + 1;
  const run = pulls
    .map((p) => [(p['review'] as Json | null | undefined)?.['run'] as Json | undefined, p] as const)
    .filter((x): x is readonly [Json, Json] => Boolean(x[0]))
    .sort((a, b) => Number(a[0]['n']) - Number(b[0]['n']));
  const going = run.find(
    ([r, p]) => !r['done'] && ['working', 'waiting'].includes(String((p['review'] as Json)['status'])),
  );
  return {
    name: c.name,
    display: c.display,
    profile: c.profile,
    open: pulls.length,
    counts,
    batch:
      run.length > 1
        ? {
            of: run.length,
            done: run.filter(([r]) => r['done']).length,
            now: going ? { number: going[1]['number'], title: going[1]['title'] } : null,
          }
        : null,
  };
}

// A ledger item as the Cases tab shows it; the chat app's ids stay behind.
function caseItem(it: Json): Json {
  const out: Json = {};
  for (const k of CASE_ITEM) {
    const v = it[k];
    if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0)) out[k] = v;
  }
  out['history'] = ((it['history'] ?? []) as unknown[][]).map((h) => [h[0], h[1]]);
  return out;
}

const SLACK_CHANNEL = /\/archives\/([A-Z0-9]+)\//;

// Where someone asked, from the link to their message: '#ask-tech', 'a DM' or '' (unknown, or not Slack). An errand's
// own thread is in your DM, so its place is only ever this.
export function askedIn(source: string, names: Map<string, string>): string {
  const ch = SLACK_CHANNEL.exec(source)?.[1];
  if (!ch) return '';
  if (ch.startsWith('D')) return 'a DM';
  const name = names.get(ch);
  if (name !== undefined) return `#${name}`;
  return ch.startsWith('C') ? 'a channel' : 'a group DM';
}

function channelNames(h: Hub, name: string): Map<string, string> {
  return new Map((h.companions.channels(name) ?? []).map((c) => [c.id, c.name]));
}

// A task card as the page shows it: times as epochs, its T3 link, who and where, its ledger and route.
function taskView(h: Hub, task: Task, profile: string, pollOf: Map<string, string>, names: Map<string, string>): Json {
  const {
    party,
    phase,
    case_link,
    project,
    route_by,
    route_why,
    started,
    ended,
    resumes_at,
    started_by,
    via,
    approved_by,
    ...rest
  } = task;
  return {
    ...rest,
    where: askedIn(task.source, names),
    startedAt: epoch(started),
    endedAt: epoch(ended) || null,
    resumesAt: resumes_at ? Number(resumes_at) : null,
    t3: task.thread ? h.t3.threadLink(profile, task.thread) : '',
    // who it is with and where it stands, and its ledger: every message in and out
    party: party || 'owner',
    phase,
    caseLink: case_link,
    items: task.items.map(caseItem),
    // where its T3 chat started and why
    route: project ? { project, by: route_by, why: route_why } : null,
    // the audit: who started it, how, who approved it
    startedBy: started_by,
    via,
    approvedBy: approved_by,
    poll: pollOf.get(task.id) ?? null,
  };
}

// An older closed task without its ledger: its last item (when it last moved) and `brief`.
function brief(t: Json): Json {
  return { ...t, conversation: [], items: (t['items'] as Json[]).slice(-1), brief: true };
}

// The pictures the chat app has, for the case views: people by name (its people list, else their saved lines), the
// companion's own icon and the owner's (the newest saved lines'); '' where none.
export function faces(people: { name: string; avatar?: string }[], tasks: { conversation: Json[] }[]): Json {
  const byName: Record<string, string> = {};
  let companion = '';
  let owner = '';
  for (const t of tasks) {
    for (const line of t.conversation.toReversed()) {
      const url = text(line['avatar']);
      const kind = line['kind'];
      if (url && kind === 'companion') companion ||= url;
      else if (url && kind === 'owner') owner ||= url;
      else if (url && kind === 'person') {
        const who = text(line['who']);
        if (!Object.hasOwn(byName, who)) byName[who] = url;
      }
    }
  }
  for (const p of people) if (p.avatar) byName[p.name] = p.avatar;
  return { people: byName, companion, owner };
}

export function health(hb: Heartbeat, appLinks: Pick<AppLink, 'name' | 'state'>[]): Json {
  return {
    connected: hb.connected ?? null, // to all its chat apps (false when any one is down)
    down: appLinks.filter((a) => a.state === 'down').map((a) => a.name), // which of them, by their channel state
    workspace: hb.workspace ?? '',
    channels: (hb.channels ?? []).length,
    people: (hb.people ?? []).length,
    agentUp: hb.agent_up ?? null, // reaches the agent's T3 (null: a companion too old to say)
  };
}

export function companionPage(v: View, name: string): Json {
  const h = v.hub;
  const c = h.companions.companion(name, true);
  const settings = h.companions.settings(name);
  const pollOf = new Map(c.polls.map((p) => [String(p['task']), String(p['id'])]));
  const names = channelNames(h, name);
  const tasks = c.tasks
    .map((t) => taskView(h, t, c.profile, pollOf, names))
    .map((t, i) => (i < LEDGER_SHOWN || OPEN.has(String(t['status'])) ? t : brief(t)));
  const hb = c.heartbeat;
  const modeSetting = settings.find(([f]) => f.key === 'mode');
  const mode = modeSetting
    ? (modeSetting[0].options?.find((o) => o.value === modeSetting[1])?.label ?? modeSetting[1])
    : (hb.mode ?? '');
  const db = h.companions.db(name);
  const sent = c.events.filter((e) => e.kind === 'sent' || e.kind === 'files');
  const out: Json = {
    name,
    app: c.app,
    apps: c.apps,
    display: c.display,
    problem: c.problem,
    profile: c.profile,
    state: c.state,
    needsYou: waiting(v.ctx, c), // the menu's count for it: tasks and requests waiting on the owner
    since: hb.since ?? null,
    seen: hb.at ?? null,
    mode,
    templateUpdate: c.template_update,
    tasks,
    caseCounts: db.cases('all', 0).counts, // counted, not loaded
    taskCount: db.tasks('all', 'any', undefined, 0, 0).total, // all of them, not `tasks`' window
    events: c.events.slice(0, 200),
    sentThisWeek: sent.filter((e) => now() - e.at < 7 * DAY),
    mine: mineCompanion(v.ctx, name),
  };
  if (!out['mine']) {
    // an admin checking on someone else's companion: its health and counts, not its work
    return { ...out, tasks: [], events: [], sentThisWeek: [], health: health(hb, c.apps) };
  }
  // a companion on its person's channels service: the channels it listens on (null: it still runs its own apps)
  out['listensOn'] = v.ctx.cluster.moved.some((m) => m.companion === name) ? listensOn(v, name) : null;
  if (shown(v.ctx, 'companion.delivered')) out['delivered'] = sent.slice(0, 100);
  if (shown(v.ctx, 'companion.polls')) out['polls'] = c.polls;
  if (shown(v.ctx, 'companion.pulls') && hb.github) {
    const byId = new Map(tasks.map((t) => [String(t['id']), t]));
    const items = c.pulls.map((p) => {
      const review = p['review'] as Json | null | undefined;
      const reviewed = review ? byId.get(String(review['task'])) : undefined;
      const shownReview = reviewed && review ? { ...review, t3: reviewed['t3'], slack: reviewed['slack'] } : review;
      return { ...p, review: shownReview, outcome: outcome(p) };
    });
    const me = settings.find(([f]) => f.key === 'github_user')?.[1];
    out['pulls'] = { github: hb.github, me: typeof me === 'string' ? me : '', items };
  }
  if (shown(v.ctx, 'companion.approvals') && mineCompanion(v.ctx, name)) out['decisions'] = db.decisions(); // theirs
  out['faces'] = faces(hb.people ?? [], c.tasks);
  if (shown(v.ctx, 'companion.ask') && hb.channels !== undefined) out['channels'] = hb.channels;
  out['health'] = health(hb, c.apps);
  if (shown(v.ctx, 'companion.settings')) {
    const people = (hb.people ?? []).map((p) => ({ value: p.id, label: p.name, avatar: p.avatar || '' }));
    out['settings'] = settings.map(([f, value]) => ({
      ...f,
      value,
      ...(f.type === 'people' || f.type === 'links' ? { options: people } : {}),
      // whose each person is (their app, '' for none), so the web app groups them without reading id shapes
      ...(f.type === 'people'
        ? { app_of: appsOf([...(Array.isArray(value) ? (value as unknown[]) : []), ...people.map((p) => p.value)]) }
        : {}),
    }));
  }
  return out;
}

// A page of the companion's cases (needs you, open or all, newest first) and every filter's count.
export function companionCases(v: View, name: string, show: string, limit: number): Json {
  const f: CaseShow = show === 'you' ? 'you' : show === 'open' ? 'open' : 'all';
  const page = v.hub.companions.db(name).cases(f, limit);
  const profile = companions(v.ctx.cluster).get(name) ?? '';
  const names = channelNames(v.hub, name);
  const cases = page.cases.map((c) => {
    const { open, needs_you, ...task } = c;
    return { ...taskView(v.hub, task, profile, new Map(), names), open, needsYou: needs_you };
  });
  return { counts: page.counts, total: page.total, cases };
}

// A page of the companion's tasks under History's filters (who: '*' anyone, 'me' you, '@Name' a person), and every
// filter's count over all its tasks. Its tasks come brief: …/tasks/:id has the rest.
export function companionTasks(
  v: View,
  name: string,
  kind: string,
  out: string,
  who: string,
  page: number,
  limit: number,
): Json {
  const k: TaskKind = (TASK_KINDS as readonly string[]).includes(kind) ? (kind as TaskKind) : 'all';
  const o: TaskOutcome = (TASK_OUTCOMES as readonly string[]).includes(out) ? (out as TaskOutcome) : 'any';
  const asker = who === 'me' ? '' : who.startsWith('@') ? who.slice(1) : undefined;
  const found = v.hub.companions.db(name).tasks(k, o, asker, page, limit);
  const profile = companions(v.ctx.cluster).get(name) ?? '';
  const names = channelNames(v.hub, name);
  const tasks = found.tasks.map((t) => ({ ...taskView(v.hub, t, profile, new Map(), names), brief: true }));
  return { counts: found.counts, total: found.total, page: found.page, tasks };
}

// One task as the companion page shows it, with its whole ledger and conversation; undefined when there is none.
export function companionTask(v: View, name: string, id: string): Json | undefined {
  const found = v.hub.companions.db(name).task(id);
  if (!found) return undefined;
  const [task, polls] = found;
  const polled = new Map(polls.map((p) => [String(p['task']), String(p['id'])]));
  return taskView(v.hub, task, companions(v.ctx.cluster).get(name) ?? '', polled, channelNames(v.hub, name));
}

// The companion's own secrets that its owner sets, by group (secrets-map.json: what each connects it to; one in no
// group, the agent bridge key agentctl makes, isn't on its page: admins still find it under Secrets).
export function companionSecrets(h: Hub, name: string): Json {
  const prefix = `companions/${name}/`;
  const groups = h.secrets.companionGroups();
  const known = h.secrets.secretsMap();
  const items = h.secrets
    .all()
    .filter((s) => s.name.startsWith(prefix) && Object.hasOwn(groups, s.name.slice(prefix.length)));
  const present = new Set(items.map((s) => s.name));
  const missing = Object.entries(known)
    .filter(([n]) => n.startsWith(prefix) && !present.has(n) && Object.hasOwn(groups, n.slice(prefix.length)))
    .map(([n, info]) => ({
      name: n,
      label: info.label ?? '',
      about: info.about ?? '',
      how: info.how ?? '',
      modified: undefined,
    }));
  const row = (
    s: { name: string; label: string; about: string; how: string; modified?: number | undefined },
    isSet: boolean,
  ): Json => {
    const file = s.name.slice(prefix.length);
    return {
      name: s.name,
      label: s.label,
      about: s.about,
      how: s.how,
      modified: s.modified ?? null,
      file,
      set: isSet,
      group: groups[file],
      required: Boolean(known[s.name]?.required), // an optional one missing stops nothing
    };
  };
  return { items: [...items.map((s) => row(s, true)), ...missing.map((m) => row(m, false))] };
}

// Where its notices to the owner go: each kind's destination, the rules in order (and any the companion leaves out),
// and the apps and home they can name.
export function companionRouting(v: View, name: string): Json {
  const list = apps(v.ctx.cluster, name);
  const config = v.hub.companions.config(name);
  const r = config.routing(list);
  return { notices: r.notices, rules: r.rules, broken: r.broken, apps: list, home: config.read(list).home };
}

// A dry run: where a notice of `kind` about the example work in `b` would go now, decided as the companion decides
// (policy.decide over the saved config; reachable: the channels live now). Also every kind's place and the rule that
// decides each kind of action (`first`: its id, or null). `b.rule`: an unsaved rule, tried in place of the saved one
// with its id, else after the others; its id reads '' when it has none yet.
export function companionRoutingTry(v: View, name: string, b: Json): Json {
  const list = apps(v.ctx.cluster, name);
  const kind = b['kind'];
  if (!(policy.KINDS as readonly unknown[]).includes(kind)) throw new Refusal('Pick a kind of notice.');
  const by = b['by'] === 'owner' ? 'owner' : 'person';
  const event: policy.WorkEvent = {
    origin: list.includes(b['origin'] as never) ? String(b['origin']) : '',
    work: (policy.WORKS as readonly unknown[]).includes(b['work']) ? (b['work'] as policy.Work) : 'task',
    by,
    access: by === 'owner' || b['access'] === true,
    project: typeof b['project'] === 'string' ? b['project'] : '',
    text: typeof b['text'] === 'string' ? b['text'] : '',
  };
  const config = v.hub.companions.config(name);
  const r = config.routing(list);
  let rules = r.rules;
  const draftRaw = b['rule'];
  if (typeof draftRaw === 'object' && draftRaw !== null && !Array.isArray(draftRaw)) {
    const raw = draftRaw as Json;
    const old = rules.find((x) => x.id === raw['id']);
    const at = old ? old.position : Math.max(-1, ...rules.map((x) => x.position)) + 1;
    const [draft, why] = policy.rule({ ...raw, id: old ? old.id : '0', position: at }, list);
    if (!draft) throw new Refusal(`Not a rule yet: ${why.join('; ')}.`);
    if (!old) draft.id = '';
    rules = [...rules.map((x) => (x === old ? draft : x)), ...(old ? [] : [draft])];
  }
  const live = v.hub.companions
    .companion(name)
    .apps.filter((a) => a.state === 'live')
    .map((a) => a.id);
  const home = config.read(list).home;
  const where = (k: policy.NoticeKind): Json => {
    const d = policy.decide(k, event, rules, r.notices, home, live);
    const to = d.to === policy.ORIGIN ? event.origin || home : d.to;
    return { to, origin: d.to === policy.ORIGIN, why: d.why };
  };
  const first: Record<string, string | null> = {};
  for (const doing of policy.DOS) first[doing] = policy.first(event, rules, doing)?.id ?? null;
  const notices: Record<string, Json> = {};
  for (const k of policy.KINDS) notices[k] = where(k);
  return { ...where(kind as policy.NoticeKind), notices, first };
}

export function companionLogs(h: Hub, name: string): Json {
  return h.companions.logTail(name);
}

export type { Ctx };

// Each person id's app; an id no app owns was always shown as Slack's.
function appsOf(ids: unknown[]): Record<string, string> {
  return Object.fromEntries(ids.map((id) => [String(id), appOfId(String(id)) ?? 'slack']));
}
