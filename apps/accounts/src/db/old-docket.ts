// The Python Docket's database, read once by the migration for its thread grants only (which companion each T3 chat
// speaks for), read-only; its boards are not carried over and the file stays where it is.
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';

export interface OldGrant {
  thread: string;
  companion: string;
  at: number;
}

export function oldGrants(path: string): OldGrant[] {
  if (!existsSync(path)) return [];
  const client = new Database(path, { readonly: true });
  try {
    const table = client.query("select name from sqlite_master where type = 'table' and name = 'grants'").get();
    if (!table) return [];
    const rows = client.query('select thread, companion, at from grants').all() as Record<string, unknown>[];
    return rows
      .filter((r) => typeof r['thread'] === 'string' && typeof r['companion'] === 'string' && r['companion'] !== '')
      .map((r) => ({
        thread: r['thread'] as string,
        companion: r['companion'] as string,
        at: typeof r['at'] === 'number' ? r['at'] : 0,
      }));
  } finally {
    client.close();
  }
}
