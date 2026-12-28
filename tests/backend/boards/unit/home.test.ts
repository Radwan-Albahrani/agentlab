// Each person's agents' board: who gets one and when, that there is only ever one, and what archiving it means.
import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { BoardsHomeService } from '#backend/src/features/boards/index.ts';
import { archiveBoard, createBoard, restoreBoard } from '#tests/backend/support/docket/legacy/boards.ts';
import { boardView, boardsView } from '#tests/backend/support/docket/legacy/issues.ts';
import { SARA, person, world, type World } from '#tests/backend/support/docket/helpers.ts';

const homeOf = (w: World, email: string) => w.run(Effect.flatMap(BoardsHomeService, (h) => h.homeOf(email)));
const ensure = (w: World, email: string) => w.run(Effect.flatMap(BoardsHomeService, (h) => h.ensure(email)));
const mine = async (w: World) => (await boardsView(w.ctx, person(SARA))).boards;

describe('the agents’ board', () => {
  test('a person gets a private one called Agents when they open Docket, once, and it is marked', async () => {
    const w = world();
    expect(await mine(w)).toMatchObject([{ name: 'Agents', kind: 'private', agents: true, linear: false }]);
    const [first] = await mine(w);
    expect(await mine(w)).toHaveLength(1);
    expect((await boardView(w.ctx, person(SARA), first?.key ?? '')).board.agents).toBe(true);
  });

  test('their other private boards are left as they are and are not marked', async () => {
    const w = world();
    createBoard(w.ctx, person(SARA), 'private', 'NOTES', 'Notes');
    expect((await mine(w)).map((b) => `${b.name} ${b.agents}`).toSorted((a, b) => a.localeCompare(b))).toEqual([
      'Agents true',
      'Notes false',
    ]);
  });

  test('calls at once make one board', async () => {
    const w = world();
    const made = await Promise.all([homeOf(w, SARA), homeOf(w, SARA), ensure(w, SARA), homeOf(w, SARA)]);
    expect(new Set([made[0].id, made[1].id, made[3].id]).size).toBe(1);
    expect(await mine(w)).toHaveLength(1);
  });

  test('archived, it does not come back on a visit; filing into it makes a new one, and restoring keeps both', async () => {
    const w = world();
    const old = await homeOf(w, SARA);
    archiveBoard(w.ctx, person(SARA), old.id);
    expect(await mine(w)).toEqual([]);
    expect((await boardsView(w.ctx, person(SARA))).archived).toMatchObject([{ id: old.id, agents: true }]);
    const next = await homeOf(w, SARA);
    expect(next.id).not.toBe(old.id);
    expect(next.key).not.toBe(old.key);
    restoreBoard(w.ctx, person(SARA), old.id);
    expect(await mine(w)).toHaveLength(2);
    expect((await homeOf(w, SARA)).agents).toBe(true);
  });

  test('someone outside the cluster gets none', async () => {
    const w = world();
    await ensure(w, 'stranger@example.com');
    expect((await boardsView(w.ctx, person(SARA, true))).others).toEqual([]);
  });
});
