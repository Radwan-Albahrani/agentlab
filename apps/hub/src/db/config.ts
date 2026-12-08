// The one writer of each companion's config.db (@agentlab/platform/companion's config tables): what its owner sets on the
// hub. The companion reads it; companion.db stays the companion's alone. Kept in SQLite's rollback journal (not WAL):
// a WAL file made by the hub (root) can't be opened read-only by the companion.
import { Database } from 'bun:sqlite';
import {
  channelFeatures,
  CONFIG_MIGRATIONS,
  instructions as instructionsTable,
  noticePrefs,
  routingRules,
} from '@agentlab/platform/companion';
import * as policy from '@agentlab/core/policy';
import { asc, eq, sql } from 'drizzle-orm';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { text } from '../shapes.ts';

type Json = Record<string, unknown>;

// A row of the channel_settings table an older hub kept (the channels service keeps these now).
export interface LegacySetting {
  app: string;
  home: number;
  paused: number;
  by: string;
}

export interface Broken {
  id: string;
  note: string;
  why: string; // why the companion leaves it out
}

export interface Routing {
  notices: Record<policy.NoticeKind, string>; // every kind: 'origin', 'home' or one of its apps
  rules: policy.Rule[]; // in order
  broken: Broken[];
}

export class Refused extends Error {
  override readonly name = 'Refused';
}

function now(): number {
  return Date.now() / 1000;
}

// The tables the stored config has (a Python hub made them one by one, as it needed each).
function tablesOf(client: Database): Set<string> {
  const rows = client.query("select name from sqlite_master where type = 'table'").all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

export class CompanionConfig {
  readonly dir: string;
  readonly path: string;

  constructor(dir: string) {
    this.dir = dir;
    this.path = join(dir, 'config.db');
  }

  // config.db read-only; `fallback` when it isn't there yet (nothing set) or can't be read now.
  private reading<T>(fallback: T, read: (db: SQLiteBunDatabase, tables: Set<string>) => T): T {
    if (!existsSync(this.path)) return fallback;
    let client: Database | undefined;
    try {
      client = new Database(this.path, { readonly: true });
      client.run('pragma busy_timeout = 3000');
      return read(drizzle({ client }), tablesOf(client));
    } catch {
      return fallback;
    } finally {
      client?.close();
    }
  }

  // config.db for writing: made (or brought to the current schema, a copy of the Python hub's file kept first).
  private writing<T>(write: (db: SQLiteBunDatabase) => T): T {
    mkdirSync(this.dir, { recursive: true });
    const existed = existsSync(this.path);
    const client = new Database(this.path, { create: true });
    try {
      const db = upgraded(client, existed, this.dir);
      let out: { value: T } | undefined;
      db.transaction((tx) => {
        out = { value: write(tx) };
      });
      if (!out) throw new Error('config.db: the write did not run');
      return out.value;
    } finally {
      client.close();
    }
  }

  // An existing config.db brought to the current schema now; false when there is none yet.
  upgrade(): boolean {
    if (!existsSync(this.path)) return false;
    const client = new Database(this.path);
    try {
      upgraded(client, true, this.dir);
      return true;
    } finally {
      client.close();
    }
  }

  // The home and paused rows an older hub kept here, which the channels service keeps now on each attachment; null
  // when there is no such table (a config.db made since, or none yet).
  legacySettings(): LegacySetting[] | null {
    return this.reading<LegacySetting[] | null>(null, (db, tables) =>
      tables.has('channel_settings')
        ? db.all<LegacySetting>(sql`select app, home, paused, by from channel_settings order by app`)
        : null,
    );
  }

  // Drops the legacy table once the channels service has its rows, a copy of config.db as it was kept first.
  dropLegacySettings(): void {
    if (!existsSync(this.path)) return;
    const client = new Database(this.path);
    try {
      client.run('pragma busy_timeout = 3000');
      if (!tablesOf(client).has('channel_settings')) return;
      keepCopy(client, join(this.dir, '.pre-channels-v2'));
      client.run('drop table channel_settings');
    } finally {
      client.close();
    }
  }

  // Where each kind of notice goes, as the companion reads it (unset, or an app it no longer runs, is where the work
  // started); then the rules in order, checked as the companion checks them, those it would leave out apart with why.
  routing(apps: readonly string[]): Routing {
    const [raw, stored] = this.reading<[Record<string, string>, Json[]]>([{}, []], (db, tables) => [
      tables.has('notice_prefs')
        ? Object.fromEntries(
            db
              .select()
              .from(noticePrefs)
              .all()
              .map((p) => [p.kind, p.dest]),
          )
        : {},
      tables.has('routing_rules') ? db.select().from(routingRules).orderBy(asc(routingRules.position)).all() : [],
    ]);
    const out: Routing = { notices: policy.prefs(raw, apps), rules: [], broken: [] };
    for (const row of stored) {
      const [r, why] = policy.rule(rawRule(row), apps);
      if (r) out.rules.push(r);
      else out.broken.push({ id: text(row['id']), note: text(row['note']), why: why.join('; ') });
    }
    return out;
  }

  // Adds a rule at the end, or replaces the one with raw's id; refused with why when the policy refuses it. Its id.
  saveRule(apps: readonly string[], raw: Json, by: string): string {
    return this.writing((db) => {
      const rows = db.select().from(routingRules).orderBy(asc(routingRules.position)).all();
      const old = rows.find((r) => r.id === raw['id']);
      if (!old && rows.length >= policy.MAX_RULES) {
        throw new Refused(`That is ${policy.MAX_RULES} rules already: delete one first.`);
      }
      const id = old?.id ?? randomBytes(8).toString('hex');
      const [r, why] = policy.rule({ ...raw, id, position: old?.position ?? rows.length }, apps);
      if (!r) throw new Refused(`Not saved: ${why.join('; ')}.`);
      const row = {
        id,
        position: r.position,
        enabled: r.enabled,
        match: { ...r.match },
        action: { ...r.action },
        note: r.note,
        updated: now(),
        by,
      };
      if (old) db.update(routingRules).set(row).where(eq(routingRules.id, id)).run();
      else db.insert(routingRules).values(row).run();
      return id;
    });
  }

  deleteRule(id: string): void {
    this.writing((db) => {
      db.delete(routingRules).where(eq(routingRules.id, id)).run();
      renumber(
        db,
        db
          .select()
          .from(routingRules)
          .orderBy(asc(routingRules.position))
          .all()
          .map((r) => r.id),
      );
    });
  }

  // Moves a rule one place up (step -1) or down (+1); at either end it stays.
  moveRule(id: string, step: number): void {
    this.writing((db) => {
      const ids = db
        .select()
        .from(routingRules)
        .orderBy(asc(routingRules.position))
        .all()
        .map((r) => r.id);
      const at = ids.indexOf(id);
      if (at < 0) throw new Refused('That rule is gone.');
      const to = Math.max(0, Math.min(ids.length - 1, at + (step > 0 ? 1 : -1)));
      ids.splice(to, 0, ...ids.splice(at, 1));
      renumber(db, ids);
    });
  }

  // Sends one kind of notice to `dest`: 'origin' (where the work started), 'home' or one of its apps.
  setNotice(apps: readonly string[], display: string, kind: string, dest: string, by: string): void {
    if (!(policy.KINDS as readonly string[]).includes(kind)) throw new Refused('That is not a kind of notice.');
    if (![policy.ORIGIN, policy.HOME, ...apps].includes(dest)) throw new Refused(`${display} is not on that app.`);
    this.writing((db) => {
      db.insert(noticePrefs)
        .values({ kind, dest, updated: now(), by })
        .onConflictDoUpdate({ target: noticePrefs.kind, set: { dest, updated: now(), by } })
        .run();
    });
  }

  // {'companion' and each of its apps: the owner's instructions} ('' where none are set).
  instructions(apps: readonly string[]): Record<string, string> {
    const stored = this.reading<Record<string, string>>({}, (db, tables) =>
      tables.has('instructions')
        ? Object.fromEntries(
            db
              .select()
              .from(instructionsTable)
              .all()
              .map((i) => [i.scope, i.text]),
          )
        : {},
    );
    return Object.fromEntries(['companion', ...apps].map((scope) => [scope, stored[scope] ?? '']));
  }

  // The companion's instructions (scope 'companion': everywhere) or one app's (its conversations only).
  setInstructions(apps: readonly string[], display: string, scope: string, text: string, by: string): void {
    if (scope !== 'companion' && !apps.includes(scope)) throw new Refused(`${display} is not on that app.`);
    if (text.length > policy.MAX_TEXT) throw new Refused(`That is longer than ${policy.MAX_TEXT} characters.`);
    const kept = text.trim();
    this.writing((db) => {
      db.insert(instructionsTable)
        .values({ scope, text: kept, updated: now(), by })
        .onConflictDoUpdate({ target: instructionsTable.scope, set: { text: kept, updated: now(), by } })
        .run();
    });
  }

  // {app: {feature: value}} as the owner set them (unchecked: each is read against its Field).
  features(): Record<string, Record<string, unknown>> {
    return this.reading({}, (db, tables) => {
      const out: Record<string, Record<string, unknown>> = {};
      if (!tables.has('channel_features')) return out;
      for (const f of db.select().from(channelFeatures).all()) (out[f.app] ??= {})[f.feature] = f.value;
      return out;
    });
  }

  setFeature(app: string, feature: string, value: unknown, by: string): void {
    this.writing((db) => {
      db.insert(channelFeatures)
        .values({ app, feature, value, updated: now(), by })
        .onConflictDoUpdate({
          target: [channelFeatures.app, channelFeatures.feature],
          set: { value, updated: now(), by },
        })
        .run();
    });
  }
}

function rawRule(row: Json): Json {
  return Object.fromEntries(['id', 'position', 'enabled', 'match', 'action', 'note'].map((k) => [k, row[k]]));
}

// positions stay 0..n-1
function renumber(db: SQLiteBunDatabase, ids: string[]): void {
  ids.forEach((id, n) => {
    db.update(routingRules).set({ position: n }).where(eq(routingRules.id, id)).run();
  });
}

// A config.db brought to the current schema, a Python hub's file copied first.
function upgraded(client: Database, existed: boolean, dir: string): SQLiteBunDatabase {
  client.run('pragma busy_timeout = 3000');
  client.run('pragma journal_mode = delete');
  if (existed && !tablesOf(client).has('__drizzle_migrations')) backup(client, dir);
  const db = drizzle({ client });
  migrate(db, CONFIG_MIGRATIONS);
  return db;
}

// A copy of the Python hub's config.db before the TypeScript hub first changes it: <dir>/.pre-ts-hub/<step>/config.db.
// Not the companion's own .pre-ts: a folder the hub (root) made there would keep the companion from adding to it.
function backup(client: Database, dir: string): void {
  keepCopy(client, join(dir, '.pre-ts-hub', CONFIG_MIGRATIONS[0]?.name ?? 'baseline'));
}

// A copy of config.db as it is, kept at <folder>/config.db (never replaced once there).
function keepCopy(client: Database, folder: string): void {
  const target = join(folder, 'config.db');
  if (existsSync(target)) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  client.run(`vacuum into '${target.replaceAll("'", "''")}'`);
}
