import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stamp } from '../../../../packages/t3/src/db/index.ts';
import { FakeT3Db } from '../../../../packages/t3/src/db/fake.ts';
import { Effect } from 'effect';
import { inContainer, type Exec } from '../../../../packages/t3/src/cli.ts';
import { addProject, notice, startChat } from '../../../../packages/t3/src/host.ts';

const DOCKER = ['docker', 'exec', '-i', '-u', 'agent', '-w', '/workspace/companions/leafy', 'c1', 't3'];

function container(answer: (argv: string[]) => Partial<Exec>) {
  const ran: { argv: string[]; input?: string | undefined }[] = [];
  const cli = inContainer('c1', '/workspace/companions/leafy', (argv, opts = {}) => {
    ran.push({ argv, input: opts.input });
    return Promise.resolve({ code: 0, stdout: '', stderr: '', ...answer(argv) });
  });
  return { cli, ran };
}

const START = {
  project: '/workspace/companions/leafy',
  title: 'Merge the leafy template update',
  provider: 'claudeAgent',
  model: 'claude-opus-5-5',
  prompt: 'merge it',
};

describe("T3 from the host, in an agent's container", () => {
  test('a project is added; a failure is a refusal in T3s words', async () => {
    const { cli, ran } = container(() => ({ code: 1, stderr: 'not a folder' }));
    const out = await Effect.runPromise(
      addProject(cli, 'leafy companion', '/workspace/companions/leafy').pipe(
        Effect.as('ok'),
        Effect.catch((e) => Effect.succeed(`${e._tag}: ${e.why}`)),
      ),
    );
    expect(out).toBe('T3Refused: add a project: not a folder');
    expect(ran[0]?.argv).toEqual([
      ...DOCKER,
      'project',
      'add',
      '--title',
      'leafy companion',
      '/workspace/companions/leafy',
    ]);
  });

  test('a chat starts on the named model with its prompt on stdin', async () => {
    const { cli, ran } = container(() => ({ stdout: JSON.stringify({ threadId: 't1' }) }));
    expect(await Effect.runPromise(startChat(cli, START))).toBe('t1');
    expect(ran[0]?.argv).toEqual([
      ...DOCKER,
      'thread',
      'start',
      '--json',
      '--title',
      'Merge the leafy template update',
      '--provider',
      'claudeAgent',
      '--model',
      'claude-opus-5-5',
      '/workspace/companions/leafy',
      '-',
    ]);
    expect(ran[0]?.input).toBe('merge it');
  });

  test("T3's refusal is the failure, in its words", async () => {
    const { cli } = container(() => ({ code: 1, stdout: JSON.stringify({ error: 'provider is disabled' }) }));
    const why = await Effect.runPromise(
      startChat(cli, START).pipe(Effect.catch((e) => Effect.succeed(`${e._tag}: ${e.why}`))),
    );
    expect(why).toBe('T3Refused: start a chat: provider is disabled');
  });
});

describe("a notice into an agent's chat, from the host", () => {
  let dir: string;
  let home: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 't3-host-'));
    home = join(dir, '.t3');
    const db = new FakeT3Db(join(home, 'userdata', 'statev2.sqlite'));
    db.startOwnChat('older', 'p', 'Older chat', stamp(1000));
    db.startOwnChat('newest', 'p', 'Newest chat', stamp(2000));
    db.startThread('worker', 'p', 'A worker', stamp(3000), 'newest');
    db.close();
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("it goes to the owner's most recently active chat, never a worker's, text on stdin", async () => {
    const { cli, ran } = container(() => ({ stdout: JSON.stringify({ delivery: 'queued' }) }));
    expect(await Effect.runPromise(notice(cli, home, 'The disk is 95% full.'))).toBe('newest');
    expect(ran).toEqual([
      { argv: [...DOCKER, 'thread', 'send', '--json', 'newest', '-'], input: 'The disk is 95% full.' },
    ]);
  });

  test('an agent with no T3 database yet is not told, and nothing runs', async () => {
    const { cli, ran } = container(() => ({}));
    expect(await Effect.runPromise(notice(cli, join(dir, 'none'), 'hi'))).toBe('');
    expect(ran).toEqual([]);
  });

  test("T3's refusal is the failure", async () => {
    const { cli } = container(() => ({ code: 1, stdout: JSON.stringify({ error: 'thread not found' }) }));
    const why = await Effect.runPromise(
      notice(cli, home, 'hi').pipe(Effect.catch((e) => Effect.succeed(`${e._tag}: ${e.why}`))),
    );
    expect(why).toBe('T3Refused: send a notice: thread not found');
  });
});
