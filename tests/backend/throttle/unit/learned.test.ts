// What the throttle learns to queue: from the memory guard's kills, per agent, forgotten once it stays light.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { ThrottleLearnedService } from '#backend/src/features/throttle/learned.service.ts';
import { FORGET_MS, listOf, programOf } from '#backend/src/features/throttle/utils/learned.ts';

const NOW = 1_800_000_000_000;
const GB = 2 ** 30;
const SCOPES = new Map([['sara', '/sys/fs/cgroup/agentlab.slice/docker-aaa.scope']]);
let dir = '';
let log = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'learned-'));
  log = join(dir, 'memguard.jsonl');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const kill = (command: string, bytes = 3 * GB, cgroup = 'docker-aaa.scope') => {
  appendFileSync(log, `${JSON.stringify({ at: NOW / 1000, cgroup, command, bytes, why: 'stall' })}\n`);
};
const service = () => ThrottleLearnedService.make(dir, log);
const round = (s: ReturnType<typeof service>, now = NOW, ran: { program: string; peakMb: number }[] = []) =>
  Effect.runPromise(
    s.round(
      SCOPES,
      ran.map((r) => ({ agent: 'sara', ...r })),
      now,
    ),
  );

test('a program the guard ended is learned for that agent; shells, listed tools and strangers are not', async () => {
  kill('gizmo check');
  kill('bash build.sh');
  kill('npm run build');
  kill('python3.12 train.py');
  kill('other test', 3 * GB, 'docker-zzz.scope'); // no running agent's
  kill('tiny run', GB / 4);
  const learned = await round(service());
  expect(listOf(learned, 'sara')).toEqual(['gizmo']);
  expect(learned['sara']?.['gizmo']?.peakMb).toBe(3072);
  expect(programOf('../x y')).toBeUndefined();
});

test('it stays while it runs heavy, and is forgotten after a while light', async () => {
  const s = service();
  kill('gizmo check');
  await round(s);
  const later = NOW + FORGET_MS;
  await round(s, later, [{ program: 'gizmo', peakMb: 2000 }]);
  expect(listOf(await round(s, later + FORGET_MS, [{ program: 'gizmo', peakMb: 100 }]), 'sara')).toEqual(['gizmo']);
  expect(listOf(await round(s, later + FORGET_MS + 1), 'sara')).toEqual([]);
});

test("the owner's off keeps a program out for good, and a half-made edit is left alone", async () => {
  const s = service();
  kill('gizmo check');
  await round(s);
  const file = join(dir, 'learned.json');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"heavyAt"', '"off": true, "heavyAt"'));
  kill('gizmo test');
  expect(listOf(await round(service(), NOW + 2 * FORGET_MS), 'sara')).toEqual([]);
  expect(readFileSync(file, 'utf8')).toContain('"off": true');
  writeFileSync(file, '{oops');
  await round(s);
  expect(readFileSync(file, 'utf8')).toBe('{oops');
});
