// What `shared-build` reads and prints, and how the Accounts app ends a transfer Docket never spoke about.
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { BUILD_NAME_MAX, BUILD_REPO, buildFileName, buildNote } from '@agentlab/core/build-rules';
import type { buildCalls } from '@agentlab/core/builds';
import type { Client } from '@agentlab/core';
import { Effect, Layer } from 'effect';
import { BuildsAgentService, BuildsCli, BuildsLink, BUILDS_USAGE } from '#backend/src/features/builds/index.ts';
import { askedOf, lookedSaid } from '#backend/src/features/builds/utils/command.ts';

const KEY = 'a1'.repeat(32);
const dir = mkdtempSync(join(tmpdir(), 'shared-build-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function command(args: string[], cwd = dir) {
  let out = '';
  let err = '';
  const code = await Effect.runPromise(
    BuildsCli.use((cli) =>
      cli.run(args, {
        cwd,
        thread: '',
        out: (t) => (out += t),
        err: (t) => (err += t),
        calls: { list: () => Promise.reject(new Error('Unable to connect')) } as never,
      }),
    ).pipe(Effect.provide(BuildsCli.layer)),
  );
  return { code, out, err };
}

describe('the command', () => {
  test('no arguments print the help with its exit codes', async () => {
    expect(await command([])).toEqual({ code: 0, out: `${BUILDS_USAGE}\n`, err: '' });
    expect(BUILDS_USAGE).toContain('3 not there');
  });

  test('a key, a repository or a file name that is none is exit 1', () => {
    for (const key of ['abc', 'A1'.repeat(32), 'a'.repeat(39), 'a'.repeat(129), `${'a'.repeat(40)}/`])
      expect(askedOf(['drop', key], dir)).toEqual({ error: 'a key is 40 to 128 lowercase hex characters' });
    for (const key of ['a'.repeat(40), 'f'.repeat(128)]) expect(askedOf(['drop', key], dir)).toMatchObject({ key });
    expect(askedOf(['drop', KEY, '--repo', 'acme'], dir)).toEqual({ error: '--repo is owner/name' });
    expect(askedOf(['drop', KEY, '--repo', 'Acme/API'], dir)).toMatchObject({ repo: 'acme/api' });
    expect(askedOf(['get', KEY], dir)).toEqual({ error: 'get needs -o <file>' });
    expect(askedOf(['get', KEY, '-o', 'a.apk', '--wait', '-1'], dir)).toHaveProperty('error');
    expect(askedOf(['put', KEY], dir)).toEqual({ error: 'put needs the file' });
    expect(askedOf(['put', KEY, 'a.apk'], dir)).toMatchObject({ file: join(dir, 'a.apk') });
  });

  test('outside a repository it asks for --repo, and an unreachable app is one sentence and exit 1', async () => {
    expect(await command(['drop', KEY])).toMatchObject({
      code: 1,
      err: 'shared-build: no GitHub remote here: give --repo owner/name\n',
    });
    expect(await command(['list'])).toMatchObject({ code: 1, err: 'shared-build: Unable to connect\n' });
    expect(JSON.parse((await command(['list', '--json'])).out)).toEqual({ state: 'error', error: 'Unable to connect' });
  });

  test('says who is building and who built', () => {
    const building = { state: 'building', claimed: false, person: 'sam@example.com', sinceMs: 0 } as const;
    expect(lookedSaid(building, 'acme/api', '')).toContain('an agent of sam@example.com is building it since');
    expect(lookedSaid({ state: 'missing', claimed: false }, 'acme/api', '')).toBe('Not there.');
  });

  test('a stored name is a safe base name, a note one line', () => {
    expect(buildFileName('/tmp/x/app-debug.apk')).toBe('app-debug.apk');
    expect(buildFileName('..\\..\\.hidden')).toBe('hidden');
    expect(buildFileName('a b;$(rm).apk')).toBe('a_b_rm_.apk');
    expect(buildFileName('../..')).toBe('file');
    expect(buildFileName(`${'a'.repeat(300)}.apk`)).toHaveLength(BUILD_NAME_MAX);
    expect(buildNote('debug\n\u001B[31mx86_64')).toBe('debug [31mx86_64');
    expect(BUILD_REPO.test('acme/api/../x')).toBe(false);
  });
});

describe('a transfer Docket says nothing about', () => {
  // the Accounts app's side, with a Docket that takes the offer and then does what the test does
  async function accounts(quietMs: number) {
    const state = { ticket: '', linked: true };
    const taking =
      <A>(answer: A) =>
      (input: { ticket: string }) => {
        state.ticket = input.ticket;
        return Promise.resolve(answer);
      };
    const docket = {
      buildPut: taking({ state: 'wanted' }),
      buildGet: taking({ state: 'found' }),
    } as unknown as Client<typeof buildCalls>;
    const link = Layer.succeed(BuildsLink, { client: () => (state.linked ? docket : undefined), quietMs });
    const service = await Effect.runPromise(
      BuildsAgentService.useSync((s) => s).pipe(Effect.provide(BuildsAgentService.layer.pipe(Layer.provide(link)))),
    );
    return { service, state };
  }

  async function handingIn() {
    const file = join(dir, 'app.apk');
    writeFileSync(file, 'bytes');
    const { service, state } = await accounts(50);
    const failed = Effect.runPromise(Effect.flip(service.put({ repo: 'acme/api', key: KEY, file, note: '' })));
    while (!state.ticket) await Bun.sleep(5);
    return { service, state, failed };
  }

  // a fetch whose file Docket is bringing over `from`
  async function fetching(quietMs: number) {
    const { service, state } = await accounts(quietMs);
    const out = join(mkdtempSync(join(dir, 'fetched-')), 'app.apk');
    const input = { repo: 'acme/api', key: KEY, out, claim: false, holder: '' };
    const ended = Effect.runPromise(service.get(input)).then(
      () => 'ok',
      (error: unknown) => (error as Error).message,
    );
    while (!state.ticket) await Bun.sleep(5);
    const from = new PassThrough();
    const sha256 = createHash('sha256').update('x'.repeat(60)).digest('hex');
    const sunk = Effect.runPromise(service.sink(state.ticket, from, { size: 60, sha256 }));
    return { state, from, out, ended, sunk };
  }

  test('a file being sent whose close never comes ends with the link, and its stream is destroyed', async () => {
    const { service, state, failed } = await handingIn();
    const source = await Effect.runPromise(service.source(state.ticket)); // never read, never closed
    state.linked = false;
    expect((await failed).message).toBe('Docket restarted during the transfer: run it again');
    expect(source?.stream.destroyed).toBe(true);
  });

  test('a file arriving that stops with no close ends with the link, and leaves nothing', async () => {
    const { state, from, out, ended, sunk } = await fetching(50);
    from.write('x'.repeat(10));
    state.linked = false;
    expect(await ended).toBe('Docket restarted during the transfer: run it again');
    expect(await sunk).toMatchObject({ ok: false });
    expect(from.destroyed).toBe(true);
    expect(readdirSync(dirname(out))).toEqual([]);
  });

  test('a file still arriving when the link goes is taken whole', async () => {
    const { state, from, out, ended, sunk } = await fetching(500);
    state.linked = false;
    for (let i = 0; i < 60; i++) {
      from.write('x');
      await Bun.sleep(15); // longer than the quiet time in all
    }
    from.end();
    expect(await sunk).toMatchObject({ ok: true });
    expect(await ended).toBe('ok');
    expect(readFileSync(out, 'utf8')).toBe('x'.repeat(60));
  });

  test('bytes that stop with no word after end it as cut off', async () => {
    const { service, state, failed } = await handingIn();
    const source = await Effect.runPromise(service.source(state.ticket));
    source?.stream.destroy();
    expect((await failed).message).toBe('the transfer was cut off: run it again');
    expect(await Effect.runPromise(service.source(state.ticket))).toBeUndefined(); // the ticket is gone with it
  });

  test('a link that goes before a byte moved ends it as a restart', async () => {
    const { state, failed } = await handingIn();
    state.linked = false;
    expect((await failed).message).toBe('Docket restarted during the transfer: run it again');
  });
});
