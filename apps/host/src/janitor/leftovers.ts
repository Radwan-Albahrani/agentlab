// What agentlab itself left on the host, found only by agentlab's own labels and names (nothing else on the machine is
// ever looked at): finished containers of checks (agentlab.check) and stopped containers of rendered stacks
// (agentlab.rendered) that a newer one replaced or whose stack is gone, agent networks (io.agentlab.cluster) of agents
// no longer in the cluster, check volumes nothing uses, and agentctl's temporary folders.
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { CleanupItem } from '@agentlab/contracts/host';
import type { Host } from '../context.ts';
import { labels, stacks } from '../watch/inventory.ts';
import { MOUNTS } from '../watch/storage.ts';
import { entries, newest, size } from './walk.ts';

export const CHECK_HOURS = 6; // a check run lasts minutes; its finished containers and volumes go after this
export const LEFTOVER_HOURS = 24;
export const TEMP_DAYS = 2;
const CHECK = 'agentlab.check';
const RENDERED = 'agentlab.rendered';
const NETWORK = 'io.agentlab.cluster'; // agentctl's label on the networks it makes, valued with the cluster's name
const PROJECT = 'com.docker.compose.project';
const SERVICE = 'com.docker.compose.service';
const CHECK_VOLUME = 'agentlab-check-tests-'; // scripts/check.sh's queue volume
const TEMP = /^agentlab-(template|objects|merge|peek)-/; // agentctl's mkdtemp prefixes
const FINISHED = new Set(['exited', 'dead', 'created']);

function rows(out: string): Record<string, string>[] {
  const got: Record<string, string>[] = [];
  for (const line of out.split('\n')) {
    try {
      const row = JSON.parse(line) as unknown;
      if (typeof row === 'object' && row !== null) got.push(row as Record<string, string>);
    } catch {
      continue;
    }
  }
  return got;
}

// Epoch s from Docker's times ("2026-12-01T10:00:00.123456789Z", "2026-12-01 10:00:00 +0000 UTC"); 0 for its zero time.
export function epoch(time: string | undefined): number {
  const t = (time ?? '')
    .trim()
    .replace(/ \+0000 UTC$/, 'Z')
    .replace(' ', 'T')
    .replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(t);
  return Number.isFinite(ms) && ms > 0 ? ms / 1000 : 0;
}

const hours = (s: number): string =>
  s >= 86400 ? `${Math.floor(s / 86400)} d` : `${Math.max(1, Math.round(s / 3600))} h`;

function item(kind: CleanupItem['kind'], name: string, outcome: CleanupItem['outcome'], why: string): CleanupItem {
  return { kind, agent: '', name, outcome, why, bytes: 0 };
}

// Removes it unless `dry`; the item says how that went.
async function remove(host: Host, dry: boolean, cmd: string[], done: CleanupItem): Promise<CleanupItem> {
  if (dry) return done;
  const { code, out } = await host.run(cmd);
  return code === 0 ? done : { ...done, outcome: 'failed', why: out.trim().split('\n').at(-1)?.slice(0, 200) ?? '' };
}

export async function containers(host: Host, dry: boolean, now = Date.now() / 1000): Promise<CleanupItem[]> {
  const listed = rows((await host.run(['docker', 'ps', '-a', '--no-trunc', '--format', '{{json .}}'])).out)
    .map((r) => ({ id: r['ID'] ?? '', name: r['Names'] ?? '', state: r['State'] ?? '', labels: labels(r['Labels']) }))
    .filter((c) => c.id && (CHECK in c.labels || RENDERED in c.labels));
  const ended = listed.filter((c) => FINISHED.has(c.state));
  if (!ended.length && !listed.some((c) => CHECK in c.labels)) return [];
  // when each stopped (or, never started, was made)
  const times = new Map<string, number>();
  if (ended.length) {
    const fmt = '{{.Id}} {{.State.FinishedAt}} {{.Created}}';
    for (const line of (await host.run(['docker', 'inspect', '-f', fmt, ...ended.map((c) => c.id)])).out.split('\n')) {
      const [id, finished, created] = line.trim().split(' ');
      if (id) times.set(id, epoch(finished) || epoch(created));
    }
  }
  const known = new Set(stacks(host.paths.compose).flatMap((s) => [s.id, s.uuid].filter(Boolean)));
  const running = new Set(
    listed.filter((c) => c.state === 'running').map((c) => `${c.labels[PROJECT]}/${c.labels[SERVICE]}`),
  );
  const out: CleanupItem[] = [];
  for (const c of ended) {
    const at = times.get(c.id);
    if (at === undefined) continue; // gone meanwhile
    const age = now - at;
    const rm = ['docker', 'rm', '-v', c.id];
    if (CHECK in c.labels) {
      out.push(
        age < CHECK_HOURS * 3600
          ? item('container', c.name, 'skipped', `a check's, finished ${hours(age)} ago; goes after ${CHECK_HOURS} h`)
          : await remove(host, dry, rm, item('container', c.name, 'cleaned', `a check's, finished ${hours(age)} ago`)),
      );
      continue;
    }
    const project = c.labels[PROJECT] ?? '';
    const replaced = running.has(`${project}/${c.labels[SERVICE]}`);
    if (!replaced && known.has(project)) {
      out.push(item('container', c.name, 'skipped', "a stopped service of the cluster's; apply starts it again"));
    } else if (age < LEFTOVER_HOURS * 3600) {
      out.push(item('container', c.name, 'skipped', `stopped ${hours(age)} ago; goes after ${LEFTOVER_HOURS} h`));
    } else {
      const why = replaced ? 'a newer container replaced it' : 'its stack is no longer in the cluster';
      out.push(await remove(host, dry, rm, item('container', c.name, 'cleaned', `${why}; stopped ${hours(age)} ago`)));
    }
  }
  for (const c of listed.filter((x) => CHECK in x.labels && x.state === 'running')) {
    out.push(item('container', c.name, 'skipped', "a check's, still running: only finished ones go"));
  }
  return out;
}

export async function networks(host: Host, dry: boolean, now = Date.now() / 1000): Promise<CleanupItem[]> {
  const cfg = host.cluster();
  const keep = new Set(['agentlab-edge', 'agentlab-docket', ...cfg.agents.map((a) => `agentlab-${a.id}`)]);
  const found = rows((await host.run(['docker', 'network', 'ls', '--no-trunc', '--format', '{{json .}}'])).out)
    .map((r) => ({ name: r['Name'] ?? '', created: epoch(r['CreatedAt']), labels: labels(r['Labels']) }))
    .filter((n) => (n.labels[NETWORK] === cfg.name && n.name.startsWith('agentlab-')) || CHECK in n.labels)
    .filter((n) => !keep.has(n.name));
  const out: CleanupItem[] = [];
  if (!found.length) return out;
  const using = new Map<string, number>(); // network -> how many containers use it, all asked at once
  const fmt = '{{.Name}} {{len .Containers}}';
  for (const line of (
    await host.run(['docker', 'network', 'inspect', '-f', fmt, ...found.map((n) => n.name)])
  ).out.split('\n')) {
    const [name, count] = line.trim().split(' ');
    if (name) using.set(name, Number(count));
  }
  for (const n of found) {
    const grace = (CHECK in n.labels ? CHECK_HOURS : LEFTOVER_HOURS) * 3600;
    const why = CHECK in n.labels ? "a check's" : 'its agent is no longer in the cluster';
    const users = using.get(n.name) ?? Number.NaN;
    if (!Number.isFinite(users) || users > 0)
      out.push(item('network', n.name, 'skipped', `${why}, but containers still use it`));
    else if (now - n.created < grace)
      out.push(item('network', n.name, 'skipped', `${why}; made ${hours(now - n.created)} ago`));
    else
      out.push(await remove(host, dry, ['docker', 'network', 'rm', n.name], item('network', n.name, 'cleaned', why)));
  }
  return out;
}

export async function volumes(host: Host, dry: boolean, now = Date.now() / 1000): Promise<CleanupItem[]> {
  const ls = ['docker', 'volume', 'ls', '--filter', 'dangling=true', '--format', '{{json .}}'];
  const names = rows((await host.run(ls)).out)
    .filter((r) => (r['Name'] ?? '').startsWith(CHECK_VOLUME) || CHECK in labels(r['Labels']))
    .map((r) => r['Name'] ?? '');
  if (!names.length) return [];
  const created = new Map<string, number>();
  for (const line of (
    await host.run(['docker', 'volume', 'inspect', '-f', '{{.Name}} {{.CreatedAt}}', ...names])
  ).out.split('\n')) {
    const [name, at] = line.trim().split(' ');
    if (name) created.set(name, epoch(at));
  }
  const out: CleanupItem[] = [];
  for (const name of names) {
    const age = now - (created.get(name) ?? now);
    out.push(
      age < CHECK_HOURS * 3600
        ? item('volume', name, 'skipped', `a check's, unused; made ${hours(age)} ago`)
        : await remove(
            host,
            dry,
            ['docker', 'volume', 'rm', name],
            item('volume', name, 'cleaned', "a check's, nothing uses it"),
          ),
    );
  }
  return out;
}

function mountPoints(mounts: string): string[] {
  try {
    return readFileSync(mounts, 'utf8')
      .split('\n')
      .map((l) => l.split(' ')[1] ?? '')
      .filter(Boolean);
  } catch {
    return [];
  }
}

// agentctl's temporary folders untouched TEMP_DAYS; never one with a disk mounted in it (a peek in progress).
export function temps(dry: boolean, now = Date.now() / 1000, dir = tmpdir(), mounts = MOUNTS): CleanupItem[] {
  const mounted = mountPoints(mounts);
  const out: CleanupItem[] = [];
  for (const e of entries(dir).filter((x) => x.dir && TEMP.test(x.name))) {
    if (mounted.some((m) => m === e.path || m.startsWith(`${e.path}/`))) {
      out.push(item('temp', e.name, 'skipped', 'a disk is mounted in it'));
      continue;
    }
    const age = now - newest(e.path);
    if (age < TEMP_DAYS * 86400) {
      out.push(item('temp', e.name, 'skipped', `in use ${hours(age)} ago; goes after ${TEMP_DAYS} days`));
      continue;
    }
    const bytes = size(e.path);
    if (!dry) rmSync(e.path, { recursive: true, force: true });
    out.push({ ...item('temp', e.name, 'cleaned', `agentctl's, untouched ${hours(age)}`), bytes });
  }
  return out;
}

export async function leftovers(host: Host, dry: boolean): Promise<CleanupItem[]> {
  return [
    ...(await containers(host, dry)),
    ...(await networks(host, dry)),
    ...(await volumes(host, dry)),
    ...temps(dry),
  ];
}
