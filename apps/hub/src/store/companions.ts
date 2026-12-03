// What a companion publishes (its folder in <data>/companions: heartbeat, companion.db, settings) and what the hub
// writes for it (settings.json, config.db), as one view per companion.
import { ADAPTERS, adapter, type ClusterJson } from '@agentlab/cluster';
import {
  dumps,
  normalise,
  type ChannelData,
  type ChannelState,
  type DecisionRow,
  type Field,
  type Heartbeat,
  type RunnerStatus,
  type WhatsappLink,
  WHATSAPP_LINK,
} from '@agentlab/companion-store';
import { writeFileAtomic } from '@agentlab/files';
import { readFileSync, statSync, openSync, readSync, closeSync, fstatSync } from 'node:fs';
import { join } from 'node:path';
import { agentDir, app, apps, companions, displayName } from '../cluster.ts';
import { CompanionConfig } from '../db/config.ts';
import { CompanionDb, type Board, type EventRow, type Json, type Task } from '../db/companion.ts';
import { now, text } from '../shapes.ts';
import { readJson, readObject, Refusal } from './files.ts';
import type { Secrets } from './secrets.ts';

export const LOG_TAIL = 200_000; // bytes
export const LIVE_WITHIN = 45; // s
export const APPS: Readonly<Record<string, string>> = Object.fromEntries(ADAPTERS.map((a) => [a.id, a.name]));
// where its owner talks to it one to one, in each app
export const DMS: Readonly<Record<string, string>> = Object.fromEntries(ADAPTERS.map((a) => [a.id, a.words.dmShort]));
// Choices that act as the owner (their Slack user token) or need a workspace: errands and team mode, dry run, and
// "everyone on the team" review requests. Only an app with `workspace` has them.
const WORKSPACE_CHOICES: Readonly<Record<string, readonly string[]>> = {
  mode: ['team', 'owner'],
  review_requests: ['team'],
};
const PHONE = /^\+?\d{7,15}$/; // international, digits only once spaces and dashes are gone

export type State = 'live' | 'disconnected' | 'offline' | 'unconfigured';

export interface Feature extends Field {
  value: unknown; // the owner's choice, else the default
}

// One chat app a companion runs on, and where its connection stands: derived once, here.
export interface AppLink {
  id: string;
  name: string;
  connected: boolean | null; // the heartbeat's word (null: the companion has not said)
  state: ChannelState;
  detail: string; // why it is down, connecting or waiting ('' when all is well)
  since: number | null;
  link: string; // the bot's own address (https://t.me/<bot>, the Slack workspace), or ''
  home: boolean;
  paused: boolean;
  features: Feature[];
}

export interface TemplateUpdate {
  state?: string;
  detail?: string;
  from?: string;
  to?: string;
  at?: string;
}

export interface Companion {
  name: string;
  app: string; // its first app
  app_name: string;
  apps: AppLink[];
  profile: string;
  display: string;
  url: string;
  problem: string;
  heartbeat: Heartbeat;
  state: State;
  tasks: Task[];
  task_count: number;
  asks: number; // requests and drafts waiting on the owner's OK with no task of their own
  decisions: DecisionRow[]; // on the owner now, oldest first: for their eyes only (screens decide)
  events: EventRow[];
  polls: Json[];
  pulls: Json[];
  template_update: TemplateUpdate;
}

export type Setting = [Field, unknown];

export class Companions {
  readonly root: string;
  private readonly cluster: () => ClusterJson;
  private readonly agentsDir: string;
  private readonly secrets: Secrets;

  constructor(root: string, cluster: () => ClusterJson, agentsDir: string, secrets: Secrets) {
    this.root = root;
    this.cluster = cluster;
    this.agentsDir = agentsDir;
    this.secrets = secrets;
  }

  folder(name: string): string {
    return join(this.root, name);
  }

  db(name: string): CompanionDb {
    return new CompanionDb(join(this.folder(name), 'companion.db'));
  }

  config(name: string): CompanionConfig {
    return new CompanionConfig(this.folder(name));
  }

  apps(name: string): string[] {
    return apps(this.cluster(), name);
  }

  heartbeat(name: string): Heartbeat {
    return readObject(join(this.folder(name), 'heartbeat.json'));
  }

  // The launcher's status.json in the agent's workspace (state, last error), or {}.
  status(name: string): RunnerStatus {
    const c = this.cluster();
    const agent = companions(c).get(name) ?? '';
    return readObject(join(agentDir(c, this.agentsDir, agent), 'workspace', '.companion', name, 'status.json'));
  }

  // The last template update agentctl applied (template.json), or {}.
  templateUpdate(name: string): TemplateUpdate {
    const r = readObject(join(this.folder(name), 'template.json'));
    if (!Object.keys(r).length) return {};
    const s = (k: string): string => (typeof r[k] === 'string' ? r[k] : '');
    return { state: s('result'), detail: s('detail'), from: s('template_from'), to: s('template_to'), at: s('at') };
  }

  // Every app it runs on (agentctl's list), each in its channel state: paused when the owner turned it off (before the
  // restart lands too), else the companion's own row while it runs; else what the secrets, runner and heartbeat say.
  appLinks(name: string, heartbeat: Heartbeat, runner: RunnerStatus, rows: Map<string, ChannelData>): AppLink[] {
    const conns = heartbeat.connections ?? {};
    const running = stateOf(heartbeat) !== 'offline' && runner.state !== 'not configured';
    const config = this.config(name);
    const list = this.apps(name);
    const chosen = config.read(list);
    const features = config.features();
    return list.map((a) => {
      const row = rows.get(a);
      const fields = row?.features ?? [];
      const link: AppLink = {
        id: a,
        name: APPS[a] ?? a,
        connected: conns[a] ?? null,
        state: 'connecting',
        detail: '',
        since: null,
        link: '',
        home: a === chosen.home,
        paused: chosen.paused.includes(a),
        features: fields.map((f) => ({ ...f, value: normalise(f, features[a]?.[f.key] ?? f.default)[0] })),
      };
      const missing = this.secrets.missingRequired(name, a);
      if (link.paused) {
        link.state = 'paused';
        link.since = row?.state === 'paused' ? row.since : null;
      } else if (running && row) {
        link.state = row.state;
        link.detail = row.detail;
        link.since = row.since;
        link.link = row.link;
      } else if (missing.length) {
        link.state = 'needs_setup';
        link.detail = `missing ${missing.join(', ')}`;
      } else if (!running) {
        link.state = 'down';
        link.detail = runner.error || 'the companion is not running';
        link.since = heartbeat.at ?? null;
      } else if (conns[a] !== undefined) {
        link.state = conns[a] ? 'live' : 'down';
      }
      return link;
    });
  }

  // What the companion's files say. List screens read it without `detail`: its tasks without their ledger items and
  // conversation, the bulk of the database.
  companion(name: string, detail = false): Companion {
    const c = this.cluster();
    const heartbeat = this.heartbeat(name);
    const board: Board = this.db(name).board(detail);
    const runner = this.status(name);
    const state: State = runner.state === 'not configured' ? 'unconfigured' : stateOf(heartbeat);
    const owner = companions(c).get(name);
    return {
      name,
      app: app(c, name),
      app_name: APPS[app(c, name)] ?? '',
      apps: this.appLinks(name, heartbeat, runner, board.channels),
      profile: owner ?? String(heartbeat.agent ?? ''),
      display: displayName(c, name),
      url: this.url(name),
      problem: runner.error ?? '',
      heartbeat,
      state,
      tasks: board.tasks,
      task_count: board.taskCount,
      asks: board.decisions.filter((d) => !d.task).length,
      decisions: board.decisions,
      events: board.events,
      polls: board.polls,
      pulls: board.pulls,
      template_update: this.templateUpdate(name),
    };
  }

  url(name: string): string {
    return `/agents/${companions(this.cluster()).get(name) ?? ''}/${name}`;
  }

  // [(field, current value)] from settings-schema.json and settings.json, without what its chat apps can't do.
  settings(name: string): Setting[] {
    const raw: unknown = readJson(join(this.folder(name), 'settings-schema.json'), []);
    let schema = (Array.isArray(raw) ? raw : []) as Field[];
    const current = readObject(join(this.folder(name), 'settings.json'));
    if (!this.apps(name).some((a) => adapter(a).workspace)) {
      // with a workspace app among its apps, its owner-acting modes work there
      schema = schema.map(withoutWorkspaceModes);
      schema = schema.filter((f) => !(Object.hasOwn(WORKSPACE_CHOICES, f.key) && (f.options ?? []).length < 2));
    }
    return schema.map((f) => [f, Object.hasOwn(current, f.key) ? current[f.key] : f.default]);
  }

  // Validates against the schema and writes settings.json; the field.
  setSetting(name: string, key: string, value: unknown): Field {
    if (!companions(this.cluster()).has(name)) throw new Refusal('Unknown companion.');
    const field = this.settings(name).find(([f]) => f.key === key)?.[0];
    if (!field) throw new Refusal('Unknown setting.');
    const path = join(this.folder(name), 'settings.json');
    const current = readObject(path);
    current[key] = checked(field, value, APPS[app(this.cluster(), name)] ?? 'Slack');
    writeFileAtomic(path, dumps(current));
    return field;
  }

  // Adds one person to a people setting, or takes them off, in the file as it is now: the companion changes it too
  // (the owner's "/allow" on WhatsApp), so a page shown before brings no one back and drops no one it didn't show.
  setPerson(name: string, key: string, person: string, on: boolean): Field {
    const stored = readObject(join(this.folder(name), 'settings.json'))[key];
    const people: unknown[] = Array.isArray(stored) ? stored.filter((p: unknown) => p !== person) : [];
    return this.setSetting(name, key, on ? [...people, person] : people);
  }

  // [{id, name, member}] the companion offers for asks, or undefined when it takes no asks.
  channels(name: string): Heartbeat['channels'] {
    return this.heartbeat(name).channels;
  }

  // (end of the companion's log, mtime); ('', 0) before it ever ran.
  logTail(name: string): { text: string; at: number } {
    const c = this.cluster();
    const agent = companions(c).get(name) ?? '';
    const path = join(agentDir(c, this.agentsDir, agent), 'workspace', '.companion', name, 'logs', 'companion.log');
    try {
      const fd = openSync(path, 'r');
      try {
        const size = fstatSync(fd).size;
        const start = Math.max(0, size - LOG_TAIL);
        const buf = Buffer.alloc(size - start);
        readSync(fd, buf, 0, buf.length, start);
        return { text: buf.toString('utf8'), at: statSync(path).mtimeMs / 1000 };
      } finally {
        closeSync(fd);
      }
    } catch {
      return { text: '', at: 0 };
    }
  }

  // Sets one of the companion's own secrets (created when missing); false if unchanged.
  saveSecret(name: string, file: string, value: string): boolean {
    const path = `companions/${name}/${file}`;
    if (!Object.hasOwn(this.secrets.secretsMap(), path)) throw new Refusal('Not one of its secrets.');
    // its app's own rules: a token is never empty, an owner is one raw person id of that app
    const owner = ADAPTERS.find((a) => a.secrets.owner === file);
    if (owner && !owner.rawId.test(value.trim()))
      throw new Refusal(`That isn't a ${owner.name} user ID: paste the number from Copy User ID.`);
    if (ADAPTERS.some((a) => a.secrets.token === file) && !value.trim()) throw new Refusal('Paste the token first.');
    const exists = this.secrets.all().some((s) => s.name === path);
    return this.secrets.save(path, value, !exists);
  }

  // What the companion wrote for linking its owner's phone while it still holds: an expired QR or code, or a failure
  // older than ten minutes, reads as null.
  whatsappCard(name: string): WhatsappLink | null {
    let link: WhatsappLink | undefined;
    try {
      link = JSON.parse(readFileSync(join(this.folder(name), WHATSAPP_LINK), 'utf8')) as WhatsappLink;
    } catch {
      return null;
    }
    if (typeof link !== 'object' || !Object.keys(link).length) return null;
    if (link.state === 'failed') return now() - (link.at ?? 0) < 600 ? link : null;
    return (link.expires ?? 0) > now() ? link : null;
  }

  // Gives one WhatsApp person access, or takes it back, in the one `access` setting (the companion's "/allow" and
  // "/deny" write it too).
  setWhatsappAccess(name: string, person: string, on: boolean): void {
    if (!this.apps(name).some((a) => adapter(a).byNumber))
      throw new Refusal(`${displayName(this.cluster(), name)} is not on WhatsApp.`);
    if (!person.endsWith('@s.whatsapp.net') && !person.endsWith('@lid'))
      throw new Refusal('That is not a WhatsApp person.');
    this.setPerson(name, 'access', person, on);
  }
}

export function stateOf(heartbeat: Heartbeat): State {
  if (now() - (heartbeat.at ?? 0) >= LIVE_WITHIN) return 'offline';
  return heartbeat.connected ? 'live' : 'disconnected';
}

function withoutWorkspaceModes(field: Field): Field {
  const drop = WORKSPACE_CHOICES[field.key];
  if (!drop || field.type !== 'choice') return field;
  const options = (field.options ?? []).filter((o) => !drop.includes(o.value));
  const first = options[0];
  const fallback = drop.includes(String(field.default)) && first ? first.value : field.default;
  return { ...field, options, default: fallback };
}

// The value as the companion will read it, refused whole if any of it was refused; then the hub's own limits on what
// it writes: text cut to 500 characters, each person once (100 at most), one pair per GitHub login, whatever its case
// (200 at most).
export function checked(field: Field, value: unknown, appName = 'Slack'): unknown {
  const [kept, refused] = normalise(field, value, appName);
  if (refused.length) throw new Refusal(refused[0]);
  if (field.type === 'text') return (kept === undefined || kept === null ? 'None' : text(kept)).slice(0, 500);
  if (field.type === 'people') return [...new Set(kept as string[])].slice(0, 100);
  if (field.type === 'links') {
    const byLogin = new Map<string, { github: string; slack: string }>();
    for (const p of kept as { github: string; slack: string }[]) {
      byLogin.set(p.github.toLowerCase(), p); // the first login's place, the last pair
    }
    return [...byLogin.values()].slice(0, 200);
  }
  return kept;
}

// A number with its country code (+49 170 1234567, 0049...) -> that person's WhatsApp id.
export function whatsappPerson(phone: string): string {
  let digits = (phone || '').replace(/[\s().-]/g, '');
  if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
  if (!PHONE.test(digits) || digits.replace(/^\+/, '').startsWith('0')) {
    throw new Refusal('Type their number with its country code, e.g. +49 170 1234567.');
  }
  return `${digits.replace(/^\+/, '')}@s.whatsapp.net`;
}

// The owner's number for a pairing code, in international digits ('' for a QR code).
export function linkPhone(phone: string): string {
  const digits = (phone || '').replace(/[\s().-]/g, '');
  if (digits && !PHONE.test(digits)) throw new Refusal('Type your number with its country code, e.g. +49 170 1234567.');
  return digits.replace(/^\+/, '');
}
