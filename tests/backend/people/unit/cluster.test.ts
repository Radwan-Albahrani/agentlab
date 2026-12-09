// Who is in the cluster (one rule: agent owners and admins, by lower-cased address) and the people hub.db's rows are
// about (one row each, added when a row of theirs is first written).
import { afterEach, describe, expect, test } from 'bun:test';
import { exampleCluster } from '@agentlab/platform/cluster/testing';
import { Effect, Layer } from 'effect';
import { RowOwnersRepository, peopleOf, rowOwners } from '#backend/src/features/people/index.ts';
import { HubBase } from '#backend/src/utils/base.ts';
import { MIGRATIONS, openDatabase } from '#backend/src/utils/database.ts';

describe('peopleOf', () => {
  test('owners and admins once each, lower-cased, trimmed and in order; nobody without an address', () => {
    const c = exampleCluster();
    const first = c.agents[0];
    if (!first) throw new Error('the example cluster has agents');
    const agents = [{ ...first, owner: ' Sara@Example.com ' }, { ...first, owner: '' }, ...c.agents];
    const people = peopleOf({ agents, auth: { ...c.auth, admins: ['ADMIN@example.com', 'sara@example.com', ' '] } });
    expect(people).toEqual([...new Set(people)].sort());
    expect(people).toContain('sara@example.com');
    expect(people).toContain('admin@example.com');
    expect(people.filter((p) => p === 'sara@example.com')).toHaveLength(1);
    expect(people.every((p) => p === p.trim().toLowerCase() && p !== '')).toBe(true);
  });
});

describe('hub.db row owners', () => {
  const opened: { close: () => void }[] = [];
  afterEach(() => {
    for (const o of opened.splice(0)) o.close();
  });

  test('a person is added once, however often a row of theirs is written', () => {
    const store = openDatabase('', MIGRATIONS.hub);
    opened.push(store);
    const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const base = { db: store.db, now: Date.now, cluster: exampleCluster, log: quiet };
    const layer = RowOwnersRepository.layer.pipe(Layer.provide(Layer.succeed(HubBase, base)));
    const owners = Effect.runSync(Effect.service(RowOwnersRepository).pipe(Effect.provide(layer)));
    owners.ensure('sara@example.com');
    owners.ensure('sara@example.com');
    owners.ensure('ada@example.com');
    expect(
      store.db
        .select()
        .from(rowOwners)
        .all()
        .map((r) => r.email)
        .sort(),
    ).toEqual(['ada@example.com', 'sara@example.com']);
  });
});
