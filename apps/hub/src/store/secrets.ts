// <data>/secrets (/secrets), each companion's companions/<name>/, each channel's channels/<id>/, the optional extra host
// folder, and their maps.
import type { ClusterJson } from '@agentlab/cluster';
import { CHANNELS_UID } from '@agentlab/contracts/channels';
import {
  closeSync,
  fchownSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { apps, companions, displayName } from '../cluster.ts';
import { isFile, keepVersion, readObject, readVersion, Refusal, versions, writeInPlace, type Json } from './files.ts';

export const EXTRA_PREFIX = 'extra/';
export const VERSIONS_KEPT = 5;
export const COMPANION_UID = 1000; // the companion containers' user, who reads its secrets
const FILE_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const COMPANION_KEY = 'companions/{companion}/';

// One entry of secrets-map.json: what a secret file is, who uses it, what applying a change does.
export interface MapEntry extends Json {
  label?: string | undefined;
  note?: string | undefined;
  about?: string | undefined;
  how?: string | undefined;
  used_by?: string[] | undefined;
  apply?: Record<string, string>[] | undefined;
  group?: string | undefined;
  required?: boolean | undefined;
  companion_apps?: string[] | undefined;
}

export interface Extra {
  folder: string; // '' when there is none
  map: string;
  label: string;
}

export interface SecretRow {
  name: string;
  label: string;
  note: string;
  about: string;
  how: string;
  used_by: string[];
  apply: Record<string, string>[];
  modified: number;
  versions: number;
  known: boolean;
  group: string;
}

function expand(value: unknown, name: string, display: string): unknown {
  if (typeof value === 'string') return value.replaceAll('{companion}', name).replaceAll('Companion', display);
  if (Array.isArray(value)) return value.map((v) => expand(v, name, display));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, name, display)]));
  }
  return value;
}

export class Secrets {
  readonly root: string;
  readonly extra: Extra;
  private readonly map: Readonly<Record<string, MapEntry>>;
  private readonly cluster: () => ClusterJson;

  constructor(root: string, map: Record<string, MapEntry>, extra: Extra, cluster: () => ClusterJson) {
    this.root = root;
    this.map = map;
    this.extra = extra;
    this.cluster = cluster;
  }

  // Secret folders as name prefixes: '', companions/<name>/, channels/<id>/ and extra/.
  private folders(): string[] {
    const named = [...companions(this.cluster()).keys()].map((n) => `companions/${n}/`);
    const channels = this.cluster().channels.map((c) => `channels/${c.id}/`);
    return ['', ...named, ...channels, ...(this.extra.folder ? [EXTRA_PREFIX] : [])];
  }

  private rootOf(folder: string): [string, string] {
    return folder === EXTRA_PREFIX ? [this.extra.folder, ''] : [this.root, folder];
  }

  path(name: string): string {
    const slash = (name || '').lastIndexOf('/');
    const folder = slash < 0 ? '' : name.slice(0, slash + 1);
    const file = name.slice(slash + 1);
    if (!this.folders().includes(folder) || !FILE_OK.test(file)) {
      throw new Refusal('Use letters, digits, dots, dashes or underscores (in companions/<name>/ for a companion).');
    }
    const [root, inner] = this.rootOf(folder);
    return join(root, inner + file);
  }

  private versionsRoot(name: string): string {
    return join(this.extra.folder && name.startsWith(EXTRA_PREFIX) ? this.extra.folder : this.root, '.versions');
  }

  private versionsFolder(name: string): string {
    if (this.extra.folder && name.startsWith(EXTRA_PREFIX)) {
      return join(this.versionsRoot(name), name.slice(EXTRA_PREFIX.length));
    }
    return join(this.versionsRoot(name), name);
  }

  // The current value kept as a version; .versions is created root's alone (0700), like the secrets.
  private keep(name: string): void {
    mkdirSync(this.versionsRoot(name), { recursive: true, mode: 0o700 });
    keepVersion(this.path(name), this.versionsFolder(name), VERSIONS_KEPT);
  }

  // The companions a {companion} entry applies to: all, or those of its "companion_apps" (e.g. Slack's app token).
  private appliesTo(info: MapEntry): string[] {
    const c = this.cluster();
    const only = info.companion_apps;
    return [...companions(c).keys()].filter((n) => only === undefined || apps(c, n).some((a) => only.includes(a)));
  }

  // {file: group} of each secret a companion's owner sets, whatever its apps: what it connects the companion to.
  companionGroups(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.map)) {
      if (k.startsWith(COMPANION_KEY) && typeof v.group === 'string') out[k.slice(COMPANION_KEY.length)] = v.group;
    }
    return out;
  }

  // What a chat app's secret file is (its companion entry, which a channel's file of that name shares), or undefined.
  appFile(file: string): MapEntry | undefined {
    return this.map[COMPANION_KEY + file];
  }

  // The files a companion can't run `app` without (the map's required entries of that app) that are unset.
  missingRequired(name: string, app: string): string[] {
    const files = Object.entries(this.map)
      .filter(([k, v]) => k.startsWith(COMPANION_KEY) && v.required && (v.companion_apps ?? []).includes(app))
      .map(([k]) => k.slice(COMPANION_KEY.length));
    return files.filter((file) => {
      try {
        return !readFileSync(this.path(`companions/${name}/${file}`), 'utf8').trim();
      } catch {
        return true; // missing, or a companion the cluster doesn't list
      }
    });
  }

  // {file name: what it is}, with {companion} entries spelled out per companion.
  secretsMap(): Record<string, MapEntry> {
    const c = this.cluster();
    const out: Record<string, MapEntry> = {};
    for (const [key, info] of Object.entries(this.map)) {
      if (key === '_about') continue;
      if (key.includes('{companion}')) {
        const entry = Object.fromEntries(Object.entries(info).filter(([k]) => k !== 'companion_apps'));
        for (const n of this.appliesTo(info)) {
          out[key.replaceAll('{companion}', n)] = expand(entry, n, displayName(c, n)) as MapEntry;
        }
      } else {
        out[key] = info;
      }
    }
    if (this.extra.folder && this.extra.map) {
      for (const [k, v] of Object.entries(readObject(this.extra.map))) {
        if (k !== '_about' && !k.includes('/')) out[EXTRA_PREFIX + k] = v as MapEntry;
      }
    }
    return out;
  }

  all(): SecretRow[] {
    const described = this.secretsMap();
    const names: string[] = [];
    for (const folder of this.folders()) {
      const [root, inner] = this.rootOf(folder);
      try {
        names.push(
          ...readdirSync(join(root, inner))
            .sort()
            .map((f) => folder + f),
        );
      } catch {
        continue;
      }
    }
    const out: SecretRow[] = [];
    for (const name of names) {
      if (!FILE_OK.test(name.slice(name.lastIndexOf('/') + 1))) continue;
      const path = this.path(name);
      if (!isFile(path)) continue;
      const info = described[name] ?? {};
      out.push({
        name,
        label: info.label ?? '',
        note: info.note ?? '',
        about: info.about ?? '',
        how: info.how ?? '',
        used_by: info.used_by ?? [],
        apply: info.apply ?? [],
        modified: statSync(path).mtimeMs / 1000,
        versions: this.versions(name).length,
        known: Object.hasOwn(described, name),
        group: this.extra.folder && name.startsWith(EXTRA_PREFIX) ? this.extra.label : '',
      });
    }
    return out;
  }

  value(name: string): string {
    return readFileSync(this.path(name), 'utf8');
  }

  versions(name: string): string[] {
    return versions(this.versionsFolder(name));
  }

  // Writes a secret, keeping the old value as a version; false when nothing changed.
  save(name: string, text: string, create = false): boolean {
    const path = this.path(name);
    const exists = isFile(path);
    if (create && exists) throw new Refusal(`${name} already exists.`);
    if (!create && !exists) throw new Refusal(`${name} does not exist.`);
    if (name.endsWith('.json')) {
      try {
        JSON.parse(text);
      } catch (error) {
        throw new Refusal(String(error), { cause: error });
      }
    }
    if (exists && this.value(name) === text) return false;
    this.keep(name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (exists)
      writeInPlace(path, text); // same inode, owner and mode: containers bind-mount the file
    else create0600(path, text, ownerOf(name));
    return true;
  }

  delete(name: string): void {
    if (!isFile(this.path(name))) throw new Refusal(`${name} does not exist.`);
    this.keep(name);
    rmSync(this.path(name));
  }

  restore(name: string, version: string): boolean {
    const text = readVersion(this.versionsFolder(name), version);
    return this.save(name, text, !isFile(this.path(name)));
  }
}

// Who reads a secret besides root: a companion's own, or the channels service a channel's.
function ownerOf(name: string): number | undefined {
  if (name.startsWith('companions/')) return COMPANION_UID;
  return name.startsWith('channels/') ? CHANNELS_UID : undefined;
}

// A new secret, private from the start: 0600, and its reader's own.
function create0600(path: string, text: string, owner: number | undefined): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    if (owner !== undefined && process.getuid?.() === 0) fchownSync(fd, owner, owner);
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}
