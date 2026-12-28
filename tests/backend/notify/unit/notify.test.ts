// An agent's notes to its owner: the `notify` command, the Accounts app's routes and their key, taken once and kept
// across restarts, the caps, and what the hub does with one in both modes.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { client } from '@agentlab/core';
import { notifyHub, notifyOwner, type Outcome } from '@agentlab/core/notify';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { AgentCtx, type Ctx } from '#backend/src/core/agent-ctx.ts';
import { Database, MIGRATIONS } from '#backend/src/core/database.ts';
import { Runner } from '#backend/src/core/runner.ts';
import { NotifyController, accountsAddress } from '#backend/src/features/notify/index.ts';
import { noteOf, said, USAGE } from '#backend/src/features/notify/utils/command.ts';

const dirs: string[] = [];
const apps: FastifyInstance[] = [];
const closers: (() => void)[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const close of closers.splice(0)) close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HOUR = 3_600_000;

// The Accounts app's notes routes over a runs.db in `dir` (a second one over the same dir is a restart), behind a key.
async function accounts(dir: string, clock: { at: number }) {
  const opened = await Effect.runPromise(Database.make(join(dir, 'runs.db'), MIGRATIONS.accounts));
  closers.push(opened.close);
  const controller = await Effect.runPromise(
    Effect.service(NotifyController).pipe(
      Effect.provide(NotifyController.layer),
      Effect.provide(
        Layer.mergeAll(
          Database.layer(opened.db),
          Runner.layer(Effect),
          AgentCtx.layer({ now: () => clock.at } as unknown as Ctx),
        ),
      ),
    ),
  );
  const app = Fastify();
  useContracts(app);
  app.addHook('onRequest', async (req, reply) => {
    if (req.headers['x-key'] !== 'k'.repeat(12)) return reply.code(403).send({ error: 'no' });
  });
  controller.routes(app);
  apps.push(app);
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  const headers = { 'x-key': 'k'.repeat(12) };
  return { base, own: client(notifyOwner, { base, headers }), hub: client(notifyHub, { base, headers }) };
}

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'notify-'));
  dirs.push(dir);
  return dir;
}

const note = (more: Partial<{ thread: string; text: string; title: string; link: string }> = {}) => ({
  thread: 't1',
  title: '',
  text: 'The deploy is live.',
  urgent: false,
  quiet: false,
  link: '',
  ...more,
});

const SENT: Outcome = { phone: 'sent', browsers: 0, finished: 'every' };

describe('the routes', () => {
  test('need the owner’s key', async () => {
    const { base } = await accounts(folder(), { at: 1 });
    for (const call of [
      () => client(notifyOwner, { base }).send(note()),
      () => client(notifyHub, { base }).pending({}),
      () => client(notifyHub, { base, headers: { 'x-key': 'wrong' } }).taken({ id: 'x', outcome: SENT }),
    ])
      await expect(call()).rejects.toMatchObject({ status: 403 });
  });

  test('a note waits until the hub takes it, once, across a restart', async () => {
    const dir = folder();
    const clock = { at: 10 * HOUR };
    const first = await accounts(dir, clock);
    const { id } = await first.own.send(note());
    expect((await first.own.outcome({ id })).outcome).toBeNull();

    const again = await accounts(dir, clock); // restarted
    const { notes } = await again.hub.pending({});
    expect(notes).toMatchObject([{ id, thread: 't1', text: 'The deploy is live.', created: clock.at }]);
    await again.hub.taken({ id, outcome: SENT });
    expect((await again.hub.pending({})).notes).toEqual([]);
    expect((await again.own.outcome({ id })).outcome).toEqual(SENT);
  });

  test('one nobody took is dropped after a day', async () => {
    const clock = { at: 10 * HOUR };
    const { own, hub } = await accounts(folder(), clock);
    await own.send(note());
    clock.at += 24 * HOUR;
    expect((await hub.pending({})).notes).toEqual([]);
  });

  test('words are one plain line, within their caps, and a link is a web or T3 address', async () => {
    const { own, hub } = await accounts(folder(), { at: HOUR });
    await own.send(note({ text: ' a\nb\u202Ec\u0007 ', title: 'x\ty', link: 'https://example.com/pr/1' }));
    expect((await hub.pending({})).notes).toMatchObject([
      { text: 'a bc', title: 'x y', link: 'https://example.com/pr/1' },
    ]);
    await expect(own.send(note({ text: '\u200B ' }))).rejects.toMatchObject({ status: 400 });
    await expect(own.send(note({ link: 'ftp://example.com/file' }))).rejects.toMatchObject({ status: 400 });
    await expect(own.send(note({ link: 'https://user:pw@example.com' }))).rejects.toMatchObject({ status: 400 });
    await expect(own.send(note({ text: 'x'.repeat(301) }))).rejects.toThrow();
  });

  test('a chat and an agent may send only so many an hour, and are told', async () => {
    const clock = { at: 10 * HOUR };
    const { own } = await accounts(folder(), clock);
    for (let i = 0; i < 6; i++) await own.send(note());
    await expect(own.send(note())).rejects.toThrow('this chat sent 6 notes');
    await expect(own.send(note())).rejects.toMatchObject({ status: 429 });
    for (let i = 0; i < 14; i++) await own.send(note({ thread: `other${i}` }));
    await expect(own.send(note({ thread: 'new' }))).rejects.toThrow('your chats sent 20 notes');
    clock.at += HOUR;
    await own.send(note());
  });
});

describe('the command', () => {
  test('prints the outcome once the hub has taken it', async () => {
    const { own, hub } = await accounts(folder(), { at: HOUR });
    const taking = (async () => {
      for (;;) {
        const { notes } = await hub.pending({});
        if (notes.length) return hub.taken({ id: notes[0]?.id ?? '', outcome: SENT });
        await Bun.sleep(5);
      }
    })();
    const text = await noteOf(own, ['--urgent', 'Done:', 'all', 'green'], 't9', { ms: 5000, everyMs: 10 });
    await taking;
    expect(text).toContain('Sent to their iPhone.');
    expect(text).toContain('also pings them');
  });

  test('says it is kept when the hub does not take it in time', async () => {
    const { own } = await accounts(folder(), { at: HOUR });
    expect(await noteOf(own, ['hi'], '', { ms: 20, everyMs: 5 })).toContain('Kept');
  });

  test('help, and two options that fight', async () => {
    const { own } = await accounts(folder(), { at: HOUR });
    expect(await noteOf(own, ['--help'], '')).toBe(USAGE);
    expect(await noteOf(own, [], '')).toBe(USAGE);
    await expect(noteOf(own, ['--urgent', '--quiet', 'x'], '')).rejects.toThrow('don’t go together');
    await expect(noteOf(own, ['--loud', 'x'], '')).rejects.toThrow();
  });

  test('says muted, no device, and how the person hears of finished chats', () => {
    expect(said({ phone: 'muted', browsers: 0, finished: 'every' })).toContain('Not sent: their iPhone is muted.');
    expect(said({ phone: 'muted', browsers: 2, finished: 'every' })).toContain('Sent to their 2 browsers.');
    expect(said({ phone: 'none', browsers: 0, finished: 'agent' })).toContain('no device linked');
    expect(said({ phone: 'none', browsers: 0, finished: 'agent' })).toContain('only when you say so');
  });

  test('reaches the Accounts app on loopback, or the address the host agent’s listens on', () => {
    expect(accountsAddress(undefined)).toBe('127.0.0.1');
    expect(accountsAddress('0.0.0.0')).toBe('127.0.0.1');
    expect(accountsAddress('172.30.0.1')).toBe('172.30.0.1');
  });
});
