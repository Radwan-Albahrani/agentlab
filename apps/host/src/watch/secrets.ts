// Changed secrets applied where they are used, per secrets-map.json's copy / restart / redeploy rules; [hub]
// extra_secrets (a folder and map outside agentlab) get the narrow restart and copy rules only.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import type { ClusterJson } from '@agentlab/cluster';
import { writeFileAtomic } from '@agentlab/files';
import { SafeFolder } from '@agentlab/files/safe';
import { z } from 'zod';
import type { Host } from '../context.ts';
import { AGENT_UID } from '../settings.ts';

export type Change = 'added' | 'changed';
export type Rule = Record<string, unknown>; // one {kind: target}, e.g. {"restart": "core"}
export type Result = [ok: boolean, message: string];
type Step = (name: string, target: string) => Promise<Result>;

const MapEntry = z.looseObject({
  apply: z.array(z.record(z.string(), z.unknown())).optional(),
  companion_apps: z.array(z.string()).optional(), // a companion's secret only for these chat apps
  group: z.string().optional(), // what it connects a companion to; without one it is no secret the owner sets
});
type MapEntry = z.infer<typeof MapEntry>;
export type SecretsMap = Record<string, MapEntry>; // its "_about" string is never a secret file's name

const COMPANION_KEY = 'companions/{companion}/';

// secrets-map.json, its entries only; throws when it is unreadable.
export function readMap(path: string): SecretsMap {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const out: SecretsMap = {};
  for (const [k, v] of Object.entries(raw)) {
    const entry = MapEntry.safeParse(v);
    if (entry.success) out[k] = entry.data;
  }
  return out;
}

// The secret files the owner of a companion running these apps sets: each app's own, app by app, then the shared
// ones, in the map's order.
export function companionKeys(map: SecretsMap, apps: readonly string[]): string[] {
  const own = Object.entries(map)
    .filter(([k, e]) => k.startsWith(COMPANION_KEY) && e.group)
    .map(([k, e]) => [k.slice(COMPANION_KEY.length), e] as const);
  const perApp = apps.flatMap((app) => own.filter(([, e]) => e.companion_apps?.includes(app)).map(([f]) => f));
  return [...perApp, ...own.filter(([, e]) => !e.companion_apps).map(([f]) => f)];
}

// Every chat app a companion can run, in the map's order.
export function chatApps(map: SecretsMap): string[] {
  const found = Object.entries(map)
    .filter(([k]) => k.startsWith(COMPANION_KEY))
    .flatMap(([, e]) => e.companion_apps ?? []);
  return [...new Set(found)];
}

// {relative path: sha256} of every file under root, hidden entries and .tmp files left out.
export function fingerprints(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (folder: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(folder).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      const full = join(folder, name);
      let dir: boolean;
      try {
        const own = lstatSync(full);
        if (own.isDirectory()) {
          walk(full);
          continue;
        }
        dir = own.isSymbolicLink() && statSync(full).isDirectory(); // a linked folder is not walked
      } catch {
        continue;
      }
      if (!dir && !name.endsWith('.tmp')) {
        out[relative(root, full).split(sep).join('/')] = createHash('sha256').update(readFileSync(full)).digest('hex');
      }
    }
  };
  walk(root);
  return out;
}

// ([name, added | changed], removed); the first look only records.
export function changes(
  known: Record<string, string>,
  current: Record<string, string>,
): [[string, Change][], string[]] {
  if (!Object.keys(known).length) return [[], []];
  const changed: [string, Change][] = Object.entries(current)
    .filter(([n, h]) => known[n] !== h)
    .map(([n]) => [n, n in known ? 'changed' : 'added']);
  return [
    changed,
    Object.keys(known)
      .filter((n) => !(n in current))
      .sort(),
  ];
}

// (rule entry, {placeholder: value}) for a secret file, or (undefined, {}).
export function match(rules: SecretsMap, name: string): [MapEntry | undefined, Record<string, string>] {
  const exact = rules[name];
  if (exact) return [exact, {}];
  for (const [key, entry] of Object.entries(rules)) {
    if (!key.includes('{')) continue;
    const pattern = `^${key.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{(\w+)\}/g, '(?<$1>[a-z0-9-]+)')}$`;
    const m = new RegExp(pattern).exec(name);
    if (m) return [entry, { ...m.groups }];
  }
  return [undefined, {}];
}

// Adds {agent_home} for a companion's secret: the home of the agent it belongs to.
export function withAgent(
  names: Record<string, string>,
  cfg: Pick<ClusterJson, 'agents' | 'companions'>,
): Record<string, string> {
  const companion = names['companion'];
  if (companion === undefined) return names;
  const agent = cfg.companions.find((c) => c.name === companion)?.agent;
  const path = cfg.agents.find((a) => a.id === agent)?.path;
  return path ? { ...names, agent_home: `${path}/home` } : names;
}

function fill(value: string, names: Record<string, string>): string {
  let out = value;
  for (const [k, v] of Object.entries(names)) out = out.replaceAll(`{${k}}`, v);
  return out;
}

// The file installed for the agent: its own, 0600, replaced whole. Inside an agent's home (a folder the agent controls)
// it is written through SafeFolder, so a link the agent planted on the way never sends root's write elsewhere.
function install(from: string, dst: string, homes: readonly string[]): void {
  const data = readFileSync(from);
  const home = homes.find((h) => dst.startsWith(`${h}/`));
  if (home === undefined) {
    writeFileAtomic(dst, data, { mode: 0o600, owner: { uid: AGENT_UID, gid: AGENT_UID } });
    return;
  }
  using folder = new SafeFolder(home, relative(home, dirname(dst)));
  folder.write(basename(dst), data, { mode: 0o600, uid: AGENT_UID });
}

const homesOf = (cfg: Pick<ClusterJson, 'agents'>): string[] =>
  cfg.agents.filter((a) => a.path).map((a) => `${a.path.replace(/\/+$/, '')}/home`);

// The path with every link resolved, as far as it exists (a file not installed yet: its folder's real path).
function realish(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

function containersOf(host: Host): { name: string; stack: string }[] {
  const got = host.store.load('containers.json') as { items?: unknown } | undefined;
  const items = Array.isArray(got?.items) ? (got.items as unknown[]) : [];
  return items.flatMap((c) => {
    const row = c as { name?: unknown; stack?: unknown };
    return typeof row.name === 'string'
      ? [{ name: row.name, stack: typeof row.stack === 'string' ? row.stack : '' }]
      : [];
  });
}

function steps(host: Host): Record<'copy' | 'restart' | 'redeploy', Step> {
  return {
    copy: async (name, dst) => {
      await Promise.resolve();
      if (dst.includes('{')) return [false, `no place to install it (${dst})`];
      if (!existsSync(dirname(dst))) return [false, `${dirname(dst)} missing (agent disk not mounted?)`];
      install(join(host.paths.secrets, name), dst, homesOf(host.cluster()));
      return [true, `installed for the agent (${basename(dst)})`];
    },
    restart: async (_name, target) => {
      const stack = `agentlab-${target}`;
      const names = containersOf(host)
        .filter((c) => c.stack === stack)
        .map((c) => c.name);
      // not created yet (a new companion waiting for its setup): it reads the secret when it starts
      if (!names.length) return [true, `applies when ${stack} starts`];
      const { code, out } = await host.run(['docker', 'restart', ...names]);
      return code === 0 ? [true, `restarted ${stack}`] : [false, `restarting ${stack} failed: ${out.slice(-200)}`];
    },
    // a deploy takes minutes: a job of its own, followed on the hub's Jobs list
    redeploy: async (_name, target) => {
      const ref = await host.enqueue.manage({ op: 'stack.deploy', stack: `agentlab-${target}` }, 'secrets');
      return [true, `recreating agentlab-${target} (job ${ref.id})`];
    },
  };
}

export async function apply(host: Host, name: string, rule: Rule, names: Record<string, string> = {}): Promise<Result> {
  const all = steps(host);
  const kind = (['copy', 'restart', 'redeploy'] as const).find((k) => k in rule);
  if (!kind) return [false, `unknown rule ${JSON.stringify(rule)}`];
  try {
    return await all[kind](name, fill(String(rule[kind]), names));
  } catch (error) {
    return [false, `${(error as Error).name}: ${(error as Error).message}`]; // one failed rule is reported, the rest run
  }
}

function detailOf(results: Result[]): string {
  return results.map(([good, msg]) => (good ? '✓ ' : '✗ ') + msg).join(' · ');
}

export interface SecretsState {
  secrets?: Record<string, string>; // file -> sha256
  extra_secrets?: Record<string, string>;
}

// check() for [hub] extra_secrets: its map lives outside agentlab, so only narrow restart/copy rules.
export async function checkExtra(host: Host, state: SecretsState): Promise<void> {
  const extra = host.cluster().hub.extra_secrets;
  const folder = extra.folder;
  if (!folder || !existsSync(folder)) {
    delete state.extra_secrets;
    return;
  }
  let rules: SecretsMap = {};
  if (extra.map) {
    try {
      rules = readMap(extra.map);
    } catch (error) {
      host.store.event('secret', 'extra secrets map unreadable', String(error), false);
    }
  }
  const restart: Step = async (_name, prefix) => {
    const names = containersOf(host)
      .filter((c) => c.name.startsWith(prefix) && !['', 'coolify'].includes(c.stack))
      .map((c) => c.name);
    if (!prefix || !names.length) return [false, `no container ${prefix}* the hub may restart`];
    const { code, out } = await host.run(['docker', 'restart', ...names]);
    return code === 0 ? [true, `restarted ${names.join(', ')}`] : [false, out.slice(-200)];
  };
  const copy: Step = async (name, dst) => {
    await Promise.resolve();
    const homes = host.cluster().agents.flatMap((a) => {
      try {
        return [realpathSync(`${a.path}/home`)];
      } catch {
        return [];
      }
    });
    const real = realish(dst);
    if (!homes.some((h) => real.startsWith(h + sep))) return [false, `${dst} is not inside an agent's home`];
    if (!existsSync(dirname(real))) return [false, `${dirname(dst)} missing`];
    install(join(folder, name), real, homes);
    return [true, `installed for the agent (${basename(real)})`];
  };
  const allowed: Record<string, Step> = { restart, copy };
  const current = fingerprints(folder);
  const [changed, removed] = changes(state.extra_secrets ?? {}, current);
  for (const [name, what] of changed) {
    const results: Result[] = [];
    for (const rule of rules[name]?.apply ?? []) {
      const kind = Object.keys(allowed).find((k) => k in rule);
      const step = kind ? allowed[kind] : undefined;
      if (!kind || !step) {
        results.push([false, `rule ${JSON.stringify(rule)} is not allowed for extra secrets`]);
        continue;
      }
      try {
        results.push(await step(name, String(rule[kind])));
      } catch (error) {
        results.push([false, `${(error as Error).name}: ${(error as Error).message}`]);
      }
    }
    const ok = results.every(([g]) => g);
    host.store.event('secret', `extra/${name} ${what}`, detailOf(results) || 'nothing to apply (read when used)', ok);
  }
  for (const name of removed) host.store.event('secret', `extra/${name} removed`);
  state.extra_secrets = current;
}

export async function check(host: Host, state: SecretsState): Promise<void> {
  let rules: SecretsMap;
  try {
    rules = readMap(host.secretsMap);
  } catch (error) {
    host.store.event('secret', 'secrets-map.json unreadable', String(error), false);
    return;
  }
  const current = fingerprints(host.paths.secrets);
  const [changed, removed] = changes(state.secrets ?? {}, current);
  for (const [name, what] of changed) {
    const [entry, found] = match(rules, name);
    const names = withAgent(found, host.cluster());
    const results: Result[] = [];
    for (const rule of entry?.apply ?? []) results.push(await apply(host, name, rule, names));
    const ok = results.every(([g]) => g);
    host.store.event('secret', `${name} ${what}`, detailOf(results) || 'nothing to apply (read when used)', ok);
  }
  for (const name of removed) host.store.event('secret', `${name} removed`);
  state.secrets = current;
  await checkExtra(host, state);
}
