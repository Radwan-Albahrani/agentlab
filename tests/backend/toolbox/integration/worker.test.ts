// The agent-worker's schedules on a real Valkey (scripts/check.sh ts starts one and sets AGENTLAB_TEST_QUEUE).
import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connection } from '@agentlab/platform/queue';
import { Effect } from 'effect';
import { migrate as migrating, migrationsFile, STEPS } from '#backend/src/core/migrate/agent-tools.ts';
import { janitorLook, start, toolsUpdate } from '#backend/src/entry/agent-tools/worker/index.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const migrate = (...args: Parameters<typeof migrating>) => Effect.runSync(migrating(...args));

test('the jobs repeat on their own: one failure never retries into the next run', () => {
  for (const def of [toolsUpdate, janitorLook]) {
    expect(def.options.attempts).toBe(1);
    expect(def.title({})).toBeTruthy();
  }
});

describe.skipIf(!socket)('on a real queue', () => {
  test('both schedules run their work, the update first only after its delay, and a failure leaves the list once a later run goes fine', async () => {
    const queueName = `tools-test-${randomBytes(4).toString('hex')}`;
    const ran: string[] = [];
    let failOnce = true;
    const { queue, worker } = await start(
      connection(socket),
      {
        check: () => {
          ran.push('check');
          return Promise.resolve('current');
        },
        look: () => {
          ran.push('look');
          if (failOnce) {
            failOnce = false;
            return Promise.reject(new Error('no /proc'));
          }
          return Promise.resolve({ stopped: [] });
        },
      },
      { checkEveryMs: 400, firstCheckMs: 600, janitorEveryMs: 200 },
      queueName,
    );
    try {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !(ran.includes('check') && ran.filter((r) => r === 'look').length >= 3)) {
        await Bun.sleep(50);
      }
      expect(ran.filter((r) => r === 'look').length).toBeGreaterThanOrEqual(3);
      expect(ran.indexOf('check')).toBeGreaterThan(ran.indexOf('look')); // T3 gets its head start
      while (Date.now() < deadline && (await queue.getFailed()).length) await Bun.sleep(50);
      expect(await queue.getFailed()).toEqual([]);
      expect((await queue.getJobSchedulers()).map((s) => s.key).toSorted()).toEqual(['janitor', 'tools-update']);
    } finally {
      await worker.close();
      await queue.obliterate({ force: true });
      await queue.close();
    }
  }, 20_000);
});

describe('the first start', () => {
  test('drops the Python test venvs once, records it, and keeps every other file', () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    try {
      mkdirSync(join(home, '.cache', 'companion-test', 'helper', 'bin'), { recursive: true });
      writeFileSync(join(home, '.cache', 'companion-test', 'helper', 'bin', 'python'), '');
      mkdirSync(join(home, '.config', 'agent'), { recursive: true });
      writeFileSync(join(home, '.config', 'agent', 't3-update.json'), '{"installed": "0.1.6"}');
      expect(migrate(home)).toEqual(STEPS.map((s) => s.id));
      expect(existsSync(join(home, '.cache', 'companion-test'))).toBe(false);
      expect(readFileSync(join(home, '.config', 'agent', 't3-update.json'), 'utf8')).toBe('{"installed": "0.1.6"}');
      expect(migrate(home)).toEqual([]); // idempotent
      expect(JSON.parse(readFileSync(migrationsFile(home), 'utf8'))).toEqual({ done: STEPS.map((s) => s.id) });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a step that fails is not recorded, so the next start runs it again', () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    try {
      let tries = 0;
      const flaky = {
        id: 'flaky',
        run: () =>
          Effect.sync(() => {
            tries += 1;
            if (tries === 1) throw new Error('disk full');
          }),
      };
      expect(() => migrate(home, [flaky])).toThrow('disk full');
      expect(migrate(home, [flaky])).toEqual(['flaky']);
      expect(migrate(home, [flaky])).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
