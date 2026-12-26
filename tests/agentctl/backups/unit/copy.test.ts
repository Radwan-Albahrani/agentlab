// One database's copy and its watchdog: a copy that grows goes on, one that stops is killed, and only a finished one
// gets the database's name. The child and the clock are fakes, except where the kill itself is tried.
import { describe, expect, test } from 'bun:test';
import { appendFileSync, readdirSync, writeFileSync } from 'node:fs';
import { Effect } from 'effect';
import { TimeoutExpired, type UtilApi } from '#agentctl/src/core/util.ts';
import { backup, BackupsCopyService } from '#agentctl/src/features/backups/index.ts';
import type { StacksDeploy, StacksQueues } from '#agentctl/src/features/stacks/index.ts';
import { tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { holdLock, makeDatabase } from '#tests/agentctl/support/sqlite.ts';

// a clock that moves only when the watchdog sleeps; `tick` runs at each look
function fakeClock(tick: (at: number) => void = () => undefined): Pick<UtilApi, 'monotonic' | 'sleep'> {
  let at = 0;
  return {
    monotonic: Effect.sync(() => at),
    sleep: (seconds) =>
      Effect.promise(async () => {
        await Bun.sleep(1);
        at += seconds;
        tick(at);
      }),
  };
}

const copyOver = (util: UtilApi) => BackupsCopyService.make(util, {} as StacksDeploy, {} as StacksQueues);

// what a copy that must fail said
const why = async (effect: Effect.Effect<void, Error>): Promise<string> =>
  (await Effect.runPromise(Effect.flip(effect))).message;

// what a child leaves beside its target while it works
function halfCopy(tmp: string): void {
  writeFileSync(tmp, 'half');
  writeFileSync(`${tmp}-journal`, 'x');
}

describe('a database’s copy', () => {
  test('one that still grows goes on long past the no-progress limit', async () => {
    const [d, done] = tempDir();
    try {
      let finished: () => void = () => undefined;
      let looked = 0;
      const copy = copyOver(
        utilWith({
          runAsync: (cmd) =>
            Effect.promise(async () => {
              halfCopy(cmd.at(-2) ?? '');
              await new Promise<void>((resolve) => (finished = resolve));
              return [0, ''];
            }),
          ...fakeClock((at) => {
            looked = at;
            appendFileSync(`${d}/out/a.db.tmp`, 'more');
            if (at >= backup.STALL_S * 3) finished();
          }),
        }),
      );
      await Effect.runPromise(copy.copyDb(d, 'a.db', `${d}/out/a.db`));
      expect(looked).toBeGreaterThanOrEqual(backup.STALL_S * 3);
      expect(readdirSync(`${d}/out`).filter((n) => n === 'a.db')).toEqual(['a.db']);
      expect(readdirSync(`${d}/out`).filter((n) => n.includes('.tmp'))).toEqual([]);
    } finally {
      done();
    }
  });

  test('one that stops growing is killed, called hung, and leaves nothing', async () => {
    const [d, done] = tempDir();
    try {
      let at = 0;
      const clock = fakeClock((now) => (at = now));
      const copy = copyOver(
        utilWith({
          runAsync: (cmd, opts) =>
            Effect.promise(async () => {
              halfCopy(cmd.at(-2) ?? '');
              await new Promise<void>((resolve) => opts?.signal?.addEventListener('abort', () => resolve()));
              return [1, ''];
            }),
          ...clock,
        }),
      );
      expect(await why(copy.copyDb(d, 'a.db', `${d}/out/a.db`))).toBe(
        `its copy hung (no progress for ${backup.STALL_S} s)`,
      );
      expect(at).toBeGreaterThanOrEqual(backup.STALL_S);
      expect(at).toBeLessThanOrEqual(backup.STALL_S + backup.WATCH_S * 2);
      expect(readdirSync(`${d}/out`)).toEqual([]);
    } finally {
      done();
    }
  });

  test('one still growing at the ceiling is called timed out, not hung', async () => {
    const [d, done] = tempDir();
    try {
      let limit = 0;
      const copy = copyOver(
        utilWith({
          runAsync: (cmd, opts) =>
            Effect.suspend(() => {
              limit = opts?.timeout ?? 0;
              halfCopy(cmd.at(-2) ?? '');
              return Effect.fail(new TimeoutExpired('timed out'));
            }),
          ...fakeClock(),
        }),
      );
      expect(await why(copy.copyDb(d, 'a.db', `${d}/out/a.db`))).toBe('its copy timed out, still growing after 60 min');
      expect(limit).toBe(backup.COPY_MAX_S);
      expect(readdirSync(`${d}/out`)).toEqual([]);
    } finally {
      done();
    }
  });

  test('the real child is killed when it makes no progress', async () => {
    const [d, done] = tempDir();
    makeDatabase(`${d}/a.db`, 't', [1]);
    const release = holdLock(`${d}/a.db`, 't'); // the child waits for it far longer than the fake clock lets it
    try {
      const copy = copyOver(utilWith(fakeClock()));
      expect(await why(copy.copyDb(d, 'a.db', `${d}/out/a.db`, 600))).toContain('its copy hung (no progress for');
      expect(readdirSync(`${d}/out`)).toEqual([]);
    } finally {
      release();
      done();
    }
  });

  test('a FIFO in a database’s place is refused without being opened', async () => {
    const [d, done] = tempDir();
    try {
      expect(Bun.spawnSync(['mkfifo', `${d}/a.db`]).success).toBe(true);
      expect(await why(copyOver(utilWith()).copyDb(d, 'a.db', `${d}/out/a.db`))).toBe('not a plain file');
      expect(readdirSync(`${d}/out`)).toEqual([]);
    } finally {
      done();
    }
  });
});
