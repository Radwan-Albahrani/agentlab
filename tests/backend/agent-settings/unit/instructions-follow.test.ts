// A running agent writes its notes again when "Instructions for everyone" changes, and not otherwise.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { AgentCtx } from '#backend/src/core/agent-ctx.ts';
import { AgentSettingsJobs } from '#backend/src/features/agent-settings/index.ts';

const dir = mkdtempSync(join(tmpdir(), 'follow-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('the notes follow the file: written for a new text, again when it is emptied, retried after a failure', async () => {
  const path = join(dir, 'instructions.md');
  const ran: string[] = [];
  let code = 0;
  const ctx = {
    env: { agentId: 'sara', sharedInstructions: path },
    sh: {
      run: (cmd: string) => {
        ran.push(cmd);
        return Promise.resolve({ code, out: '' });
      },
    },
    log: { warn: () => {} },
  } as unknown as AgentCtx['Service'];
  const jobs = Effect.runSync(
    Effect.service(AgentSettingsJobs).pipe(
      Effect.provide(AgentSettingsJobs.layer.pipe(Layer.provide(Layer.succeed(AgentCtx, ctx)))),
    ),
  );
  const follow = () => Effect.runPromise(jobs.follow);
  await follow(); // no file yet (the host agent never has one)
  expect(ran).toEqual([]);
  writeFileSync(path, 'be kind');
  code = 1;
  await follow();
  code = 0;
  await follow();
  await follow();
  expect(ran).toEqual(["agent-config notes 'sara'", "agent-config notes 'sara'"]);
  writeFileSync(path, '');
  await follow();
  expect(ran).toHaveLength(3);
});
