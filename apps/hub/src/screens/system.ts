// The cluster's screens: Services, Configs, Storage, Manage agents, Secrets, Notifications, Display.
import { hubUrls, type ClusterJson } from '@agentlab/platform/cluster';
import type { CleanupItem, CleanupRun, Usage } from '@agentlab/core/host';
import type { JobView } from '@agentlab/core/jobs';
import { IN_POOL } from '@agentlab/core/storage';
import { anyPublished, companions, fixedOwner, isHostAgent, owner, owners } from '../cluster.ts';
import { mineSecret, person, shown, type Ctx } from '../ctx.ts';
import { items as displayItems, modeOf } from '../display.ts';
import { byDomain, byStack, domainOf, healthy, stackLabel, stackRow, AGENT_STACK, type StackRow } from '../domains.ts';
import { peopleDisks } from '../needs.ts';
import { DEFAULTS } from '../notify/settings.ts';
import type { SecretRow } from '../store/secrets.ts';
import { watcherAlive } from '../upstream/host.ts';
import { converts, shownProfiles, type View } from './common.ts';

type Json = Record<string, unknown>;

export async function services(v: View): Promise<Json> {
  const groups = byStack(v.ctx.cluster, (await v.hub.host.snapshot()).containers.items);
  const out: { domains: Json[]; other: StackRow[] } = { domains: [], other: [] };
  for (const [prof, sids] of byDomain(v.ctx, [...groups.keys()])) {
    const stacks = sids.map((sid) => stackRow(v.ctx.cluster, sid, groups.get(sid) ?? []));
    if (prof) out.domains.push({ profile: prof, stacks });
    else out.other = stacks;
  }
  return out;
}

export function configs(v: View): Json {
  const stacks = new Map(v.hub.stacks.list().map((s) => [s.id, s]));
  const out: { domains: Json[]; other: Json[] } = { domains: [], other: [] };
  const named = companions(v.ctx.cluster);
  for (const [prof, sids] of byDomain(v.ctx, [...stacks.keys()])) {
    const rows = sids.map((sid) => {
      const role = domainOf(v.ctx.cluster, sid)[1];
      return {
        id: sid,
        label: stackLabel(v.ctx.cluster, sid),
        profile: prof,
        role,
        modified: stacks.get(sid)?.modified,
        companion: role !== null && role !== 'agent' && named.has(role) ? role : null,
      };
    });
    if (prof) out.domains.push({ profile: prof, stacks: rows });
    else out.other = rows;
  }
  return out;
}

// One stack's compose file and its recent deploys; undefined when there is none the viewer may see.
export async function config(v: View, sid: string): Promise<Json | undefined> {
  if (!v.hub.stacks.list().some((s) => s.id === sid)) return undefined;
  const [prof, role] = domainOf(v.ctx.cluster, sid);
  if (prof && !shown(v.ctx, `profile.${prof}`)) return undefined;
  const events = (await v.hub.host.snapshot()).events.filter((e) => e.kind === 'deploy').slice(0, 50);
  return {
    id: sid,
    label: stackLabel(v.ctx.cluster, sid),
    role,
    text: v.hub.stacks.read(sid),
    path: `${v.ctx.cluster.data}/rendered/compose/${sid}/docker-compose.yml`,
    deploys: events.filter((e) => e.title.startsWith(`${sid} `)).slice(0, 6),
  };
}

// [{email, agents, size?, ...}]: each person in scope with their disk and the agents on it.
function peopleRows(v: View, usage: Usage | null): Json[] {
  const disks = peopleDisks(usage);
  const visible = new Set(shownProfiles(v));
  const out: Json[] = [];
  for (const [email, ids] of owners(v.ctx.cluster)) {
    if (!shown(v.ctx, `person.${email}`) || !ids.some((a) => visible.has(a))) continue;
    out.push({ email, agents: ids.filter((a) => visible.has(a)), ...disks.get(email) });
  }
  return out;
}

// Every disk image (an admin's: it's ops) with its real size; an unused one with what a look inside found.
async function diskImages(v: View, usage: Usage | null): Promise<Json[]> {
  const out: Json[] = [];
  for (const i of usage?.images ?? []) {
    const row: Json = { ...i };
    if (!i.used) {
      try {
        row['peek'] = (await v.hub.host.api.peek({ disk: i.person })).peek;
      } catch {
        row['peek'] = null;
      }
    }
    out.push(row);
  }
  return out;
}

export async function storage(v: View): Promise<Json> {
  const snapshot = await v.hub.host.snapshot();
  const u = snapshot.usage;
  const mode = v.ctx.cluster.storage.mode;
  const manage = shown(v.ctx, 'storage.manage');
  const kinds = new Set(['cleanup', 'alert', 'scan', 'restart', 'storage']);
  const out: Json = {
    reported: u !== null,
    mode,
    manage,
    pool: mode === 'shared' && manage ? (u?.pool ?? null) : null,
    people: mode === 'per-person' ? peopleRows(v, u) : [],
    converts: converts(v, u),
    images: manage ? await diskImages(v, u) : [],
    events: manage ? snapshot.events.filter((e) => kinds.has(e.kind)).slice(0, 30) : [],
  };
  const b = u?.budget;
  if (manage && b) out['budget'] = { ...b, parts: b.parts.map((p) => ({ ...p, inPool: IN_POOL.has(p.key) })) };
  const scan = u?.scan;
  if (scan?.stored) {
    // an older scan measured file sizes, not what they take on disk
    const profs: Json[] = [];
    for (const prof of shownProfiles(v)) {
      const mine = scan.items.filter((i) => i.agent === prof);
      const total = mine.find((i) => i.path === '')?.bytes ?? 0;
      if (!total) continue;
      const top = mine
        .filter((i) => i.path && !i.path.includes('/'))
        .map((i) => ({ path: i.path, bytes: i.bytes }))
        .sort((a, b) => b.bytes - a.bytes);
      profs.push({ name: prof, total, top, biggest: biggest(mine) });
    }
    const shownScan: Json = { at: scan.at, took: scan.took, profiles: profs };
    const pool = out['pool'] as { used: number } | null;
    if (pool && manage) shownScan['reconcile'] = reconcile(pool, scan);
    out['scan'] = shownScan;
  }
  return out;
}

const FOLDER_HINTS: [string, string][] = [
  [
    'home/.local/share/docker',
    "Docker inside the agent: images, containers and volumes (cleanup prunes what's unused)",
  ],
  ['home/.local/share', 'Tool data, including Docker inside the agent'],
  ['home/.cache', 'Tool and package caches; they rebuild themselves'],
  ['home/.bun', "Bun's package store, shared by every node_modules"],
  ['home/.t3', 'T3: chats, attachments and its runtime'],
  ['home/.codex', 'Codex sessions and history'],
  ['home/.npm', 'npm cache'],
  ['home/.claude', 'Claude Code sessions and settings'],
  ['workspace/worktrees', 'Worktrees for agent chats; idle ones are removed'],
  ['linuxbrew', 'Homebrew tools'],
];

// One line on what a folder is, for the Storage screen.
export function folderHint(path: string): string {
  for (const [prefix, hint] of FOLDER_HINTS) if (path === prefix || path.startsWith(`${prefix}/`)) return hint;
  const parts = path.split('/');
  if (parts[0] === 'home' && parts.length > 1 && !(parts[1] ?? '').startsWith('.')) {
    return "A scratch folder in the agent's home; node_modules and venvs go after 2 days untouched";
  }
  if (parts[0] === 'workspace' && parts.length === 2) return 'A repository the agent works in';
  return '';
}

function depth(path: string): number {
  return path.split('/').length - 1;
}

// The largest second-level folders, each named by the subfolder holding most of it (home/.local becomes
// home/.local/share/docker when that is 13 of its 14 GB).
export function biggest(rows: { path: string; bytes: number }[], n = 6, dominant = 0.6): Json[] {
  const sizes = new Map(rows.filter((i) => i.path).map((i) => [i.path, i.bytes]));
  const out: { path: string; bytes: number; hint: string }[] = [];
  for (const [path, size] of sizes) {
    if (depth(path) !== 1) continue;
    let name = path;
    for (;;) {
      let big: [string, number] | undefined;
      for (const [p, b] of sizes) {
        if (p.startsWith(`${name}/`) && depth(p) === depth(name) + 1 && (!big || b > big[1])) big = [p, b];
      }
      if (!big || big[1] < dominant * size) break;
      name = big[0];
    }
    out.push({ path: name, bytes: sizes.get(name) ?? 0, hint: folderHint(name) });
  }
  return out.sort((a, b) => b.bytes - a.bytes).slice(0, n);
}

// How the agents' stored bytes add up to the pool's used figure: the disk's own bookkeeping, and the change since.
export function reconcile(
  pool: { used: number },
  scan: { units?: Record<string, number>; items: { path: string; bytes: number }[] },
): Json | null {
  const atScan = Object.values(scan.units ?? {}).reduce((a, b) => a + b, 0);
  const folders = scan.items.filter((i) => i.path === '').reduce((a, i) => a + i.bytes, 0);
  if (!atScan || !folders) return null;
  return { now: pool.used, atScan, folders, overhead: Math.max(0, atScan - folders), since: pool.used - atScan };
}

// A host job as the Manage page draws it: queued, running, or finished with whether it worked. Delayed ones (the
// schedules' next runs) aren't changes yet, so the page never sees them.
function manageJob(j: JobView): Json {
  const finished = j.state === 'completed' || j.state === 'failed';
  return {
    id: j.id,
    op: j.name,
    title: j.title,
    state: finished ? (j.state === 'completed' ? 'done' : 'failed') : j.state === 'active' ? 'running' : 'queued',
    queued: j.createdAt / 1000,
    ...(j.startedAt ? { started: j.startedAt / 1000 } : {}),
    ...(finished && j.finishedAt ? { finished: j.finishedAt / 1000 } : {}),
    ...(finished ? { ok: j.state === 'completed' } : {}),
    ...(j.failedReason ? { message: j.failedReason } : {}),
  };
}

// The admin's agent management: every agent with its limits and disk, disk sizing, and the host's jobs.
export async function manage(v: View): Promise<Json> {
  const c = v.ctx.cluster;
  const snapshot = await v.hub.host.snapshot();
  const u = snapshot.usage;
  const perPerson = c.storage.mode === 'per-person';
  const items = snapshot.containers.items;
  const scan = new Map(
    (u?.scan?.stored ? u.scan.items : []).filter((i) => i.path === '').map((i) => [i.agent, i.bytes]),
  );
  const people = peopleDisks(u);
  // the host agent is no container to resize or remove: [host_agent] in cluster.toml is its settings
  const agentRows = c.agents
    .filter((a) => !isHostAgent(c, a.id))
    .map((a) => {
      const rows = items.filter((r) => r.stack === `${AGENT_STACK}${a.id}`);
      const state = rows.length && rows.every(healthy) ? 'up' : rows.length ? 'starting' : 'down';
      return {
        id: a.id,
        owner: a.owner,
        memory: a.memory,
        cpus: a.cpus,
        customMemory: a.memory !== c.defaults.memory,
        customCpus: a.cpus !== c.defaults.cpus,
        state,
        used: scan.get(a.id) ?? null,
        disk: perPerson ? (people.get(a.owner.toLowerCase()) ?? null) : null,
      };
    });
  return {
    agents: agentRows,
    owners: [...new Set(agentRows.map((a) => a.owner).filter(Boolean))].sort(),
    defaults: c.defaults,
    storage: {
      mode: c.storage.mode,
      personSize: c.storage.person_size,
      hostReserve: c.storage.host_reserve,
      host: perPerson ? (u?.pool ?? null) : null,
      pool: perPerson ? null : (u?.pool ?? null),
      people: perPerson
        ? [...owners(c)].map(([email, ids]) => ({
            email,
            agents: ids.filter((id) => !isHostAgent(c, id)),
            ...people.get(email),
          }))
        : [],
    },
    jobs: snapshot.jobs.filter((j) => j.state !== 'delayed').map(manageJob),
    watcher: watcherAlive(snapshot),
    access: accessSetup(v.ctx),
    ...(c.auth.mode === 'tailscale' ? { address: address(c) } : {}),
  };
}

// The machine's short tailnet name, which plain-http links use, and the full name beside it.
function address(c: ClusterJson): Json {
  const hub = hubUrls(c);
  return { short: c.short_host, set: c.short_host_set, full: c.domain, hub: hub.url, hubFull: hub.full };
}

// What adding an agent involves here: who it can be for, and how people reach it.
export function accessSetup(ctx: Ctx): Json {
  const auth = ctx.cluster.auth;
  return {
    mode: auth.mode,
    cloudflare: auth.mode === 'cloudflare-access' || auth.ingress === 'cloudflared',
    published: anyPublished(ctx.cluster),
    fixedOwner: fixedOwner(ctx.cluster),
  };
}

export function effect(s: SecretRow): string {
  if (!s.known) return 'Not mapped yet: nothing happens on change.';
  const parts: string[] = [];
  for (const r of s.apply) {
    if ('copy' in r) parts.push('copied into the agent');
    else if (r['restart'] !== undefined) parts.push(`restarts ${r['restart'].replace(/-+$/, '')}`);
  }
  return parts.length ? `On change: ${parts.join(', ')}.` : s.note || 'Read when used: nothing to apply.';
}

// What a change does, as filter categories: restart, copy, read or unmapped.
export function kinds(s: SecretRow): string[] {
  if (!s.known) return ['unmapped'];
  const found = new Set<string>();
  for (const r of s.apply) {
    if ('copy' in r) found.add('copy');
    else if ('restart' in r) found.add('restart');
  }
  return found.size ? [...found].sort() : ['read'];
}

export async function secrets(v: View): Promise<Json> {
  const mine = v.hub.secrets.all().filter((s) => mineSecret(v.ctx, s.name));
  const items = mine.map((s) => ({
    name: s.name,
    label: s.label,
    used_by: s.used_by,
    about: s.about,
    how: s.how,
    modified: s.modified,
    versions: s.versions,
    group: s.group,
    effect: effect(s),
    kinds: kinds(s),
  }));
  const events = (await v.hub.host.snapshot()).events.filter((e) => e.kind === 'secret').slice(0, 20);
  return { items, events };
}

// The signed-in person's own phone: its settings, their agents being watched, and their own recent pushes.
export async function notifications(v: View): Promise<Json> {
  const who = person(v.ctx);
  const s = who ? v.hub.phones.load(who) : { ...DEFAULTS };
  const mine = shownProfiles(v).filter((p) => owner(v.ctx.cluster, p) === who); // pings go to an agent's owner only
  const watching = v.hub.watcher?.status ?? new Map<string, string>();
  const recent = (who ? v.hub.bark.history(who) : []).slice(0, 15).map((r) => ({
    at: r.at,
    kind: r.ok ? 'sent' : 'failed',
    ok: r.ok,
    title: r.title + (r.subtitle ? ` · ${r.subtitle}` : ''),
    detail: r.ok ? r.body : `not sent: ${r.detail}`,
  }));
  return {
    configured: Boolean(v.hub.bark.url),
    barkUp: await v.hub.bark.serverUp(),
    barkPublic: v.hub.env.barkPublic,
    person: who,
    agents: mine.length,
    watching: mine.filter((n) => watching.get(n) === 'watching').length,
    settings: {
      deviceKey: s.device_key,
      minMinutes: s.min_minutes,
      muted: s.muted,
      encrypt: s.encrypt,
      encKey: s.enc_key,
      reregister: s.device_key ? s.reregister : null, // Bark has no push token for this phone since then
    },
    alerts: v.ctx.viewer.admin ? s.alerts : null, // homelab alerts: admins only
    recent,
  };
}

export function displaySettings(ctx: Ctx): Json {
  const groups = new Map<string, Json[]>();
  for (const i of displayItems(ctx.cluster)) {
    groups.set(i.group, [
      ...(groups.get(i.group) ?? []),
      { key: i.key, label: i.label, mode: modeOf(ctx.cluster, i.key, ctx.display) },
    ]);
  }
  return { presenting: ctx.display.presenting, groups: [...groups].map(([name, list]) => ({ name, items: list })) };
}

const JANITOR_JOBS = new Set(['janitor', 'janitor-preview']);

// What the viewer may read of an item: another person's worktree is only "a worktree" (admins see status, not work).
function cleanupItem(v: View, i: CleanupItem): CleanupItem {
  if (i.kind !== 'worktree' || !i.agent || shown(v.ctx, `own.${i.agent}`)) return i;
  return { ...i, name: 'a worktree', why: i.why.replace(/; saved as \S+/, '; its work saved') };
}

function cleanupRun(v: View, r: CleanupRun): Json {
  const count = (o: CleanupItem['outcome']): number => r.items.filter((i) => i.outcome === o).length;
  return {
    ...r,
    items: r.items.map((i) => cleanupItem(v, i)),
    cleaned: count('cleaned'),
    skipped: count('skipped'),
    failed: count('failed'),
  };
}

// The step a cleanup's job last reported ({step: "Checking demo's processes…"}).
function stepOf(progress: JobView['progress']): string | null {
  const step = progress && typeof progress === 'object' ? progress['step'] : undefined;
  return typeof step === 'string' && step ? step : null;
}

// The Cleanup page: the janitor's schedule, the job under way (its state drives the page), its last failure, the
// preview and every run kept.
export async function cleanup(v: View): Promise<Json> {
  const snapshot = await v.hub.host.snapshot();
  const [log, schedules] = await Promise.allSettled([v.hub.host.api.cleanup({}), v.hub.host.api.schedules({})]);
  const jobs = snapshot.jobs.filter((j) => JANITOR_JOBS.has(j.name)).sort((a, b) => b.createdAt - a.createdAt);
  // a delayed one is the schedule's next run, shown as `next`, not one waiting its turn
  const live = jobs.find((j) => ['waiting', 'active', 'retrying'].includes(j.state));
  const failed = jobs.find((j) => j.state === 'failed');
  const janitor =
    schedules.status === 'fulfilled' ? schedules.value.schedules.find((s) => s.name === 'janitor') : undefined;
  const runs = log.status === 'fulfilled' ? log.value.runs : [];
  const preview = log.status === 'fulfilled' ? log.value.preview : null;
  return {
    reported: snapshot.up && log.status === 'fulfilled',
    next: janitor?.next ?? null,
    pattern: janitor?.pattern ?? null,
    running: live
      ? {
          preview: live.name === 'janitor-preview',
          state: live.state === 'active' ? 'running' : 'queued',
          since: live.createdAt,
          step: live.state === 'active' ? stepOf(live.progress) : null, // what it is doing now, in words
        }
      : null,
    failed:
      failed && (!runs[0] || failed.createdAt / 1000 > runs[0].at)
        ? { reason: failed.failedReason ?? '', at: failed.finishedAt }
        : null,
    // a preview older than the last run says nothing about now
    preview: preview && (!runs[0] || preview.at > runs[0].at) ? cleanupRun(v, preview) : null,
    runs: runs.map((r) => cleanupRun(v, r)),
  };
}

// re-exported for the tests' golden screens
export { healthy };
