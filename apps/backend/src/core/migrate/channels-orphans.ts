// What channels v2's migration leaves behind, listed before it runs: rows of a channel that is gone (old services never
// deleted them), and threads and policies of a companion no longer attached. Only an old channels.db (it still has its
// `owners` table) has any; the log says each, then the migration does not copy them.
import type { Opened } from '@agentlab/platform/db';

const OLD_TABLES = ['threads', 'contacts', 'store', 'owners', 'policies', 'links', 'buttons'] as const;

const hasTable = (db: Opened['sqlite'], name: string): boolean =>
  Boolean(db.query("select 1 from sqlite_master where type = 'table' and name = ?").get(name));

export function orphansOf(db: Opened['sqlite']): string[] {
  if (!hasTable(db, 'owners') || !hasTable(db, 'channels')) return [];
  const out: string[] = [];
  for (const table of OLD_TABLES) {
    const rows = db
      .query(
        `select channel, count(*) as n from ${table} where channel not in (select id from channels) group by channel`,
      )
      .all() as { channel: string; n: number }[];
    for (const r of rows) out.push(`${table}: ${r.n} row(s) of the removed channel ${r.channel}`);
  }
  for (const table of ['threads', 'policies']) {
    const rows = db
      .query(
        `select t.channel, t.companion, count(*) as n from ${table} t
         where t.channel in (select id from channels) and not exists (
           select 1 from channels c, json_each(c.config, '$.attach') a
           where c.id = t.channel and json_extract(a.value, '$.companion') = t.companion)
         group by t.channel, t.companion`,
      )
      .all() as { channel: string; companion: string; n: number }[];
    for (const r of rows) out.push(`${table}: ${r.n} row(s) of ${r.companion}, no longer attached to ${r.channel}`);
  }
  return out;
}
