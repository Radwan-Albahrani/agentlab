// A column the code counts in seconds and the table keeps in whole ms.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { eq, lt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { secondsMs } from '#backend/src/core/utils/seconds-column.ts';

const things = sqliteTable('things', {
  id: text('id').primaryKey(),
  at: secondsMs('at_ms').notNull(),
  taken: secondsMs('taken_ms'),
  n: integer('n'),
});

test('seconds in the code are integer ms in the table, and read back as they were written', () => {
  const sqlite = new Database(':memory:');
  sqlite.run('create table things (id text primary key, at_ms integer not null, taken_ms integer, n integer)');
  const db = drizzle({ client: sqlite });
  db.insert(things).values({ id: 'a', at: 1_796_946_489.446, taken: null }).run();
  db.insert(things).values({ id: 'b', at: 5, taken: 7.25 }).run();
  expect(sqlite.query('select id, at_ms, taken_ms, typeof(at_ms) as kind from things order by id').all()).toEqual([
    { id: 'a', at_ms: 1_796_946_489_446, taken_ms: null, kind: 'integer' },
    { id: 'b', at_ms: 5000, taken_ms: 7250, kind: 'integer' },
  ]);
  expect(db.select().from(things).where(eq(things.id, 'a')).get()).toMatchObject({
    at: 1_796_946_489.446,
    taken: null,
  });
  expect(db.select().from(things).where(lt(things.at, 10)).all()).toMatchObject([{ id: 'b', at: 5, taken: 7.25 }]);
  sqlite.close();
});
