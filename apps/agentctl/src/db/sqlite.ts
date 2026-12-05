// Consistent copies of live SQLite databases for backups: VACUUM INTO from a read-only connection, waiting a while for a
// writer's lock before it gives up.
import { Database } from 'bun:sqlite';

// A consistent copy of `src` at `dst` (which must not exist yet); throws when it can't be made within busyS.
export function vacuumInto(src: string, dst: string, busyS: number): void {
  const db = new Database(src, { readonly: true });
  try {
    db.run(`PRAGMA busy_timeout = ${Math.round(busyS * 1000)}`);
    db.run('VACUUM INTO ?', [dst]);
  } finally {
    db.close();
  }
}

// What the channels cutover compares in a companion.db: its task and item counts, and its store rows (raw JSON text)
// whose keys start with `prefix`.
export interface CompanionFacts {
  tasks: number;
  items: number;
  rows: Record<string, string>;
}

export function companionFacts(path: string, prefix: string): CompanionFacts {
  const db = new Database(path, { readonly: true });
  try {
    db.run('PRAGMA busy_timeout = 10000');
    const count = (table: string): number =>
      Number((db.query(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n);
    const rows = prefix
      ? (db
          .query('SELECT key, value FROM store WHERE substr(key, 1, ?) = ? ORDER BY key')
          .all(prefix.length, prefix) as {
          key: string;
          value: string;
        }[])
      : [];
    return {
      tasks: count('tasks'),
      items: count('items'),
      rows: Object.fromEntries(rows.map((r) => [r.key, r.value])),
    };
  } finally {
    db.close();
  }
}

// A companion's config.db chat settings by app: its home app, the paused ones, and each app's features.
export interface ChatSettings {
  home: string;
  paused: string[];
  features: Record<string, Record<string, unknown>>;
}

export function chatSettings(path: string): ChatSettings {
  const db = new Database(path, { readonly: true });
  try {
    db.run('PRAGMA busy_timeout = 10000');
    const settings = db.query('SELECT app, home, paused FROM channel_settings').all() as {
      app: string;
      home: number;
      paused: number;
    }[];
    const features: Record<string, Record<string, unknown>> = {};
    for (const f of db.query('SELECT app, feature, value FROM channel_features').all() as {
      app: string;
      feature: string;
      value: string | null;
    }[]) {
      const mine = features[f.app] ?? {};
      mine[f.feature] = f.value === null ? null : (JSON.parse(f.value) as unknown);
      features[f.app] = mine;
    }
    return {
      home: settings.find((s) => s.home)?.app ?? '',
      paused: settings.filter((s) => s.paused).map((s) => s.app),
      features,
    };
  } finally {
    db.close();
  }
}

// The values of one column of a table, for checks and tests.
export function columnValues(path: string, table: string, column: string): unknown[] {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query(`SELECT "${column}" AS v FROM "${table}"`)
      .all()
      .map((row) => (row as { v: unknown }).v);
  } finally {
    db.close();
  }
}

// A companion.db and config.db with only what companionFacts and chatSettings read, for tests.
export function makeCompanionDbs(
  folder: string,
  data: {
    tasks: number;
    items: number;
    rows: Record<string, unknown>;
    home: string;
    paused: string[];
    features: [string, string, unknown][];
  },
): void {
  const comp = new Database(`${folder}/companion.db`, { create: true });
  try {
    comp.run('CREATE TABLE tasks (id TEXT PRIMARY KEY)');
    comp.run('CREATE TABLE items (id TEXT PRIMARY KEY)');
    comp.run('CREATE TABLE store (key TEXT PRIMARY KEY, value JSON NOT NULL, updated FLOAT)');
    comp.transaction(() => {
      for (let i = 0; i < data.tasks; i++) comp.run('INSERT INTO tasks VALUES (?)', [`t${i}`]);
      for (let i = 0; i < data.items; i++) comp.run('INSERT INTO items VALUES (?)', [`i${i}`]);
      for (const [key, value] of Object.entries(data.rows))
        comp.run('INSERT INTO store (key, value) VALUES (?, ?)', [key, JSON.stringify(value)]);
    })();
  } finally {
    comp.close();
  }
  const conf = new Database(`${folder}/config.db`, { create: true });
  try {
    conf.run('CREATE TABLE channel_settings (app TEXT PRIMARY KEY, home BOOLEAN, paused BOOLEAN)');
    conf.run('CREATE TABLE channel_features (app TEXT, feature TEXT, value JSON)');
    const apps = new Set([data.home, ...data.paused].filter(Boolean));
    for (const app of apps)
      conf.run('INSERT INTO channel_settings VALUES (?, ?, ?)', [
        app,
        app === data.home ? 1 : 0,
        data.paused.includes(app) ? 1 : 0,
      ]);
    for (const [app, feature, value] of data.features)
      conf.run('INSERT INTO channel_features VALUES (?, ?, ?)', [app, feature, JSON.stringify(value)]);
  } finally {
    conf.close();
  }
}

// A small database with one table of integers, for tests.
export function makeDatabase(path: string, table: string, values: number[]): void {
  const db = new Database(path, { create: true });
  try {
    db.run(`CREATE TABLE "${table}" (x INTEGER)`);
    const insert = db.prepare(`INSERT INTO "${table}" (x) VALUES (?)`);
    for (const v of values) insert.run(v);
  } finally {
    db.close();
  }
}

// A writer mid-transaction on such a database, holding its lock, for tests; -> what rolls it back and lets go.
export function holdLock(path: string, table: string): () => void {
  const db = new Database(path);
  db.run('BEGIN EXCLUSIVE');
  db.run(`INSERT INTO "${table}" (x) VALUES (2)`);
  return () => {
    db.run('ROLLBACK');
    db.close();
  };
}
