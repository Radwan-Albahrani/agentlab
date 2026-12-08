// The companion's side of the companion <-> hub contract: writes companion.db and heartbeat.json, reads settings.json
// and config.db (the hub's), keeps whatsapp-link.json while the owner links their phone.
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';
import { asc, eq, getTableColumns, getTableName, inArray, ne, sql, type SQL } from 'drizzle-orm';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { COMPANION_MIGRATIONS } from './migrations.ts';
import { dumps, normalise } from './settings-rule.ts';
import {
  WHATSAPP_LINK,
  channelFeatures,
  channelSettings,
  channels,
  decisions,
  events,
  instructions,
  items,
  meta,
  noticePrefs,
  polls,
  pulls,
  routingRules,
  store,
  tasks,
  thread,
  type CardRow,
  type ChannelData,
  type ConfigSnapshot,
  type DecisionRow,
  type Field,
  type Heartbeat,
  type ItemRow,
  type Json,
  type LineRow,
  type PollRow,
  type PullRow,
  type WhatsappLink,
} from './tables.ts';

export const CONFIG_EVERY = 2_000; // ms a read of config.db is reused

export function noConfig(): ConfigSnapshot {
  return { home: '', paused: [], notices: {}, rules: [], instructions: {}, features: {} };
}

export function writeJson(path: string, data: unknown, indent?: number): void {
  writeFileAtomic(path, JSON.stringify(data, null, indent));
}

export function readJsonOr(path: string, fallback: unknown): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return fallback;
  }
}

// A deep equality of JSON values (rows written before are skipped when unchanged).
export function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function now(): number {
  return Date.now() / 1000;
}

// companion.db opened read-write in WAL mode, its schema migrated (a backup taken first when anything is to change).
export function openCompanionDb(path: string): { db: SQLiteBunDatabase; client: Database } {
  const fresh = !existsSync(path);
  const client = new Database(path, { create: true });
  client.run('pragma journal_mode = wal');
  client.run('pragma busy_timeout = 5000');
  const tracked = client
    .query("select name from sqlite_master where type = 'table' and name = '__drizzle_migrations'")
    .all().length;
  const ran = tracked ? (client.query('select count(*) as n from __drizzle_migrations').get() as { n: number }).n : 0;
  const next = COMPANION_MIGRATIONS[ran];
  if (!fresh && next) backup(client, path, next.name);
  addLateColumns(client);
  const db = drizzle({ client });
  migrate(db, COMPANION_MIGRATIONS);
  return { db, client };
}

// A copy of the database as it was before a migration: <dir>/.pre-ts/<step>/companion.db, the same mode.
function backup(client: Database, path: string, step: string): void {
  const dir = join(path, '..', '.pre-ts', step);
  const target = join(dir, 'companion.db');
  if (existsSync(target)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  client.run(`vacuum into '${target.replaceAll("'", "''")}'`);
}

// A table an older companion made before a column existed gains it (with its default), as the Python one did.
function addLateColumns(client: Database): void {
  for (const table of COMPANION_TABLES) {
    const name = getTableName(table);
    const have = new Set((client.query(`pragma table_info("${name}")`).all() as { name: string }[]).map((c) => c.name));
    if (!have.size) continue;
    for (const col of Object.values(getTableColumns(table)) as SQLiteColumn[]) {
      if (have.has(col.name)) continue;
      const fallback = col.default;
      const kept =
        col.notNull && (typeof fallback === 'string' || typeof fallback === 'boolean')
          ? ` NOT NULL DEFAULT ${typeof fallback === 'string' ? `'${fallback}'` : fallback ? "'1'" : "'0'"}`
          : '';
      client.run(`alter table "${name}" add column "${col.name}" ${col.getSQLType()}${kept}`);
    }
  }
}

type Writer = SQLiteBunDatabase | Parameters<Parameters<SQLiteBunDatabase['transaction']>[0]>[0];

const COMPANION_TABLES: SQLiteTable[] = [events, tasks, thread, items, decisions, channels, polls, pulls, store, meta];

function upsert(db: Writer, table: SQLiteTable, key: string[], rows: Json[]): void {
  if (!rows.length) return;
  const cols = getTableColumns(table);
  const set: Record<string, SQL> = {};
  for (const [name, col] of Object.entries(cols)) {
    if (!key.includes(name)) set[name] = sql.raw(`excluded."${col.name}"`);
  }
  const target = key.map((k) => cols[k]).filter((c) => c !== undefined);
  db.insert(table).values(rows).onConflictDoUpdate({ target, set }).run();
}

export interface StoreOptions {
  name: string;
  agent: string;
  dir: string;
  schema: readonly Field[];
}

export class CompanionStore {
  readonly name: string;
  readonly agent: string;
  readonly dir: string;
  readonly since = now();
  readonly schema: readonly Field[];
  readonly db: SQLiteBunDatabase;
  private readonly client: Database;
  private settings: Record<string, unknown> = {};
  private settingsMtime: number | null = null;
  private readonly written = new Map<string, string>(); // row key -> JSON last written
  private configRead: [number, ConfigSnapshot] = [0, noConfig()];

  constructor(opts: StoreOptions) {
    this.name = opts.name;
    this.agent = opts.agent;
    this.dir = opts.dir;
    this.schema = opts.schema;
    mkdirSync(opts.dir, { recursive: true });
    const { db, client } = openCompanionDb(join(opts.dir, 'companion.db'));
    this.db = db;
    this.client = client;
    writeJson(join(opts.dir, 'settings-schema.json'), opts.schema);
  }

  close(): void {
    this.client.close();
  }

  // settings.json's value, its refused entries left out, else the schema default.
  setting(key: string): unknown {
    const path = join(this.dir, 'settings.json');
    try {
      const m = statSync(path).mtimeMs;
      if (m !== this.settingsMtime) {
        const read = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        this.settings = typeof read === 'object' && read !== null && !Array.isArray(read) ? (read as Json) : {};
        this.settingsMtime = m;
      }
    } catch {
      this.settings = {};
      this.settingsMtime = null;
    }
    const field = this.schema.find((f) => f.key === key);
    if (!field) throw new Error(`no setting ${key}`);
    const [value] = normalise(field, key in this.settings ? this.settings[key] : field.default);
    return value;
  }

  // Write values into settings.json (the hub's file: read, merge, replace whole), keeping the others.
  setSettings(values: Json): void {
    if (!Object.keys(values).length) return;
    const path = join(this.dir, 'settings.json');
    const old = readJsonOr(path, {});
    const base = typeof old === 'object' && old !== null && !Array.isArray(old) ? (old as Json) : {};
    writeFileAtomic(path, dumps({ ...base, ...values }));
    this.settingsMtime = null;
  }

  // What the owner set on the hub (config.db, read-only, re-read at most every CONFIG_EVERY). A missing file or table
  // reads as the defaults; a read that fails keeps the last one.
  config(): ConfigSnapshot {
    const [at, last] = this.configRead;
    if (Date.now() - at < CONFIG_EVERY) return last;
    const path = join(this.dir, 'config.db');
    let snap = noConfig();
    try {
      if (existsSync(path)) snap = readConfig(path);
    } catch {
      snap = last;
    }
    this.configRead = [Date.now(), snap];
    return snap;
  }

  heartbeat(beat: Heartbeat): void {
    writeJson(join(this.dir, 'heartbeat.json'), {
      name: this.name,
      agent: this.agent,
      at: now(),
      since: this.since,
      ...beat,
    });
  }

  // What the hub shows the owner to link their phone, private to root and the companion; null removes it.
  whatsappLink(link: WhatsappLink | null): void {
    const path = join(this.dir, WHATSAPP_LINK);
    if (link === null) {
      rmSync(path, { force: true });
      return;
    }
    writeFileAtomic(path, JSON.stringify({ ...link, at: now() }), { mode: 0o600 });
  }

  private changed<R extends { id: string }>(prefix: string, rows: readonly R[]): [R, string][] {
    const out: [R, string][] = [];
    for (const r of rows) {
      const text = JSON.stringify(r);
      if (this.written.get(prefix + r.id) !== text) out.push([structuredClone(r), text]);
    }
    return out;
  }

  private remember(prefix: string, rows: [{ id: string }, string][]): void {
    for (const [r, text] of rows) this.written.set(prefix + r.id, text);
  }

  private replaced(key: string, rows: unknown): boolean {
    const text = JSON.stringify(rows);
    if (this.written.get(key) === text) return false;
    this.written.set(key, text);
    return true;
  }

  // Upsert changed task cards (every value stored as text).
  tasks(cards: readonly CardRow[]): void {
    const changed = this.changed('', cards);
    if (!changed.length) return;
    const at = now();
    const rows = changed.map(([c]) => {
      const row: Json = { updated: at };
      for (const [k, v] of Object.entries(c)) row[camel(k)] = v ? String(v) : '';
      return row;
    });
    upsert(this.db, tasks, ['id'], rows);
    this.remember('', changed);
  }

  items(rows: readonly ItemRow[]): void {
    const changed = this.changed('item:', rows);
    if (!changed.length) return;
    const at = now();
    upsert(
      this.db,
      items,
      ['id'],
      changed.map(([r]) => ({ ...r, updated: at })),
    );
    this.remember('item:', changed);
  }

  // Upsert changed thread messages of the cases. `whole`: these rows are that case's whole conversation, so its other
  // stored rows are gone and removed.
  lines(rows: readonly LineRow[], whole?: string): void {
    const changed = this.changed('line:', rows);
    const at = now();
    this.db.transaction((tx) => {
      if (changed.length) {
        upsert(
          tx,
          thread,
          ['id'],
          changed.map(([r]) => ({ ...r, updated: at })),
        );
      }
      if (whole !== undefined) {
        const keep = new Set(rows.map((r) => r.id));
        const stale = tx
          .select({ id: thread.id })
          .from(thread)
          .where(eq(thread.task, whole))
          .all()
          .map((r) => r.id)
          .filter((id) => !keep.has(id));
        if (stale.length) tx.delete(thread).where(inArray(thread.id, stale)).run();
        for (const id of stale) this.written.delete(`line:${id}`);
      }
    });
    this.remember('line:', changed);
  }

  polls(rows: readonly PollRow[]): void {
    const changed = this.changed('poll:', rows);
    if (!changed.length) return;
    const at = now();
    upsert(
      this.db,
      polls,
      ['id'],
      changed.map(([p]) => ({
        id: p.id,
        task: p.task,
        open: p.open,
        closes: p.closes,
        data: {
          closed: p.closed,
          question: p.question,
          channel: p.channel,
          link: p.link,
          multiple: p.multiple,
          options: p.options,
        },
        updated: at,
      })),
    );
    this.remember('poll:', changed);
  }

  // Replace what waits for the owner (and how the hub's answers turned out) if anything changed.
  decisions(rows: readonly DecisionRow[]): void {
    if (!this.replaced('decisions', rows)) return;
    this.db.transaction((tx) => {
      tx.delete(decisions).run();
      if (rows.length) {
        tx.insert(decisions)
          .values(
            rows.map(({ id, kind, state, at, ...data }) => ({ id, kind, state, at, data: data as unknown as Json })),
          )
          .run();
      }
    });
  }

  // Replace each chat app's connection if anything changed.
  channels(rows: readonly ChannelData[]): void {
    if (!this.replaced('channels', rows)) return;
    const at = now();
    this.db.transaction((tx) => {
      tx.delete(channels).run();
      if (rows.length)
        tx.insert(channels)
          .values(rows.map((r) => ({ ...r, updated: at })))
          .run();
    });
  }

  // Replace the pull request list if anything changed.
  pulls(rows: readonly PullRow[]): void {
    if (!this.replaced('pulls', rows)) return;
    this.db.transaction((tx) => {
      tx.delete(pulls).run();
      if (rows.length) {
        tx.insert(pulls)
          .values(
            rows.map(({ id, repo, number, updated, ...data }) => ({
              id,
              repo,
              number,
              updated,
              data: data as unknown as Json,
            })),
          )
          .run();
      }
    });
  }

  event(kind: string, title: string, opts: { task?: string; to?: string; detail?: unknown; ok?: boolean } = {}): void {
    this.db
      .insert(events)
      .values({
        at: now(),
        kind,
        title: title.slice(0, 200),
        task: opts.task ?? null,
        to: opts.to ?? null,
        detail: detailText(opts.detail).slice(0, 4000),
        ok: opts.ok ?? true,
      })
      .run();
  }

  // Every stored record, as the JSON it was saved as.
  storeAll(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const r of this.db.select().from(store).all()) out[r.key] = r.value;
    return out;
  }

  storePut(values: Readonly<Record<string, unknown>>): void {
    const keys = Object.keys(values);
    if (!keys.length) return;
    const at = now();
    upsert(
      this.db,
      store,
      ['key'],
      keys.map((key) => ({ key, value: values[key], updated: at })),
    );
  }

  storeDelete(keys: readonly string[]): void {
    if (keys.length)
      this.db
        .delete(store)
        .where(inArray(store.key, [...keys]))
        .run();
  }

  // A one-time migration step's record (idempotent steps: done once, then skipped).
  done(step: string): boolean {
    return this.db.select().from(meta).where(eq(meta.key, step)).all().length > 0;
  }

  markDone(step: string, value = 'done'): void {
    upsert(this.db, meta, ['key'], [{ key: step, value, at: now() }]);
  }

  // A consistent copy of companion.db while it is in use (VACUUM INTO), readable by its owner only.
  backupTo(path: string): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rmSync(path, { force: true });
    this.client.run(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
    chmodSync(path, 0o600);
  }
}

function detailText(detail: unknown): string {
  if (detail === undefined || detail === null || detail === '') return '';
  if (typeof detail === 'string') return detail;
  if (detail instanceof Error) return detail.message;
  return JSON.stringify(detail);
}

function camel(key: string): string {
  return key.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
}

// config.db read-only: the tables an older hub had not made yet read as the defaults.
export function readConfig(path: string): ConfigSnapshot {
  const client = new Database(path, { readonly: true });
  try {
    client.run('pragma busy_timeout = 2000');
    const db = drizzle({ client });
    const names = new Set(
      (client.query("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map(
        (r) => r.name,
      ),
    );
    const snap = noConfig();
    if (names.has('channel_settings')) {
      const rows = db.select().from(channelSettings).all();
      snap.home = rows.find((r) => r.home)?.app ?? '';
      snap.paused = rows.filter((r) => r.paused).map((r) => r.app);
    }
    if (names.has('notice_prefs')) {
      for (const p of db.select().from(noticePrefs).all()) snap.notices[p.kind] = p.dest;
    }
    if (names.has('routing_rules')) {
      snap.rules = db
        .select()
        .from(routingRules)
        .all()
        .map((r) => ({
          id: r.id,
          position: r.position,
          enabled: r.enabled,
          match: r.match,
          action: r.action,
          note: r.note,
        }));
    }
    if (names.has('instructions')) {
      for (const i of db.select().from(instructions).all()) snap.instructions[i.scope] = i.text;
    }
    if (names.has('channel_features')) {
      for (const f of db.select().from(channelFeatures).all()) {
        (snap.features[f.app] ??= {})[f.feature] = f.value;
      }
    }
    return snap;
  } finally {
    client.close();
  }
}

// The T3 chats a companion's tasks ran in, from its companion.db (read-only, live); none before it has tasks.
export function companionThreads(path: string): string[] {
  if (!existsSync(path)) return [];
  const client = new Database(path, { readonly: true });
  try {
    client.run('pragma busy_timeout = 10000');
    if (!client.query("select 1 from sqlite_master where type = 'table' and name = 'tasks'").get()) return [];
    return drizzle({ client })
      .selectDistinct({ thread: tasks.thread })
      .from(tasks)
      .where(ne(tasks.thread, ''))
      .orderBy(asc(tasks.thread))
      .all()
      .map((r) => r.thread);
  } finally {
    client.close();
  }
}
