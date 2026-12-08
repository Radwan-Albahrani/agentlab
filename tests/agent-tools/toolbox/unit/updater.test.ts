import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FEEDS } from '@agentlab/platform/releases';
import { setRuns, t3Db } from '#agent-tools/src/db/t3-fixture.ts';
import {
  alignPool,
  alignT3,
  due,
  noteWaiting,
  runningT3,
  settingsFrom,
  SUPERVISOR,
  updateTools,
  version,
  Waiter,
  type Exec,
  type Settings,
} from '#agent-tools/src/updater.ts';

const PS_015 = 'bash -lc exec t3 serve\n/home/agent/.t3/runtime/versions/0.1.5/t3 serve --host 0.0.0.0 --port 3773\n';

let dir = '';
let waiting = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'updater-'));
  waiting = join(dir, 'cfg', 't3-update.json');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const runsDb = (...statuses: string[]): string =>
  t3Db(join(dir, 's.db'), { runs: statuses.map((status, i) => ({ run: String(i), thread: 't', status })) });

// Stands in for running commands: answers `t3 --version`, records everything else.
class Runner {
  calls: string[][] = [];
  t3: string;
  constructor(t3 = 't3 v0.1.6') {
    this.t3 = t3;
  }
  run: Exec = (cmd) => {
    this.calls.push([...cmd]);
    return Promise.resolve({ code: 0, stdout: cmd.at(-1) === 't3 --version' ? this.t3 : '' });
  };
  get restarted(): string[][] {
    return this.calls.filter((c) => c.slice(-2).join(' ') === 'restart t3');
  }
}

test('reads the running version from the server binary path', () => {
  expect(runningT3(PS_015)).toBe('0.1.5');
  expect(runningT3('python3 app.py\n')).toBe('');
});

test('restarts T3 when a newer one is installed and nothing runs', async () => {
  const r = new Runner();
  const db = runsDb('completed', 'cancelled', 'failed', 'interrupted', 'rolled_back');
  expect(await alignT3(r.run, PS_015, db, waiting)).toBe('restarted');
  expect(r.restarted).toEqual([[...SUPERVISOR, 'restart', 't3']]);
});

test('a T3 that does not answer after its restart goes back to the version before, which is held', async () => {
  const r = new Runner();
  const down: Exec = (cmd) => (cmd[0] === 'curl' ? Promise.resolve({ code: 7, stdout: '' }) : r.run(cmd));
  const state = join(dir, 'tools.json');
  const db = runsDb('completed');
  expect(await alignT3(down, PS_015, db, waiting, state, () => Promise.resolve())).toBe('restarted');
  expect(r.calls.some((c) => c.at(-1)?.endsWith('install_t3 0.1.5'))).toBe(true);
  expect(r.restarted).toHaveLength(2);
  const held = JSON.parse(readFileSync(state, 'utf8')) as { held: Record<string, unknown> };
  expect(held.held['t3']).toMatchObject({ version: '0.1.6', previous: '0.1.5', check: 'server' });
});

test('never restarts mid-turn', async () => {
  const r = new Runner();
  expect(await alignT3(r.run, PS_015, runsDb('completed', 'running'), waiting)).toBe('busy');
  expect(r.restarted).toEqual([]);
});

test('a run with an end time is over, whatever its status', async () => {
  const db = runsDb('completed', 'some_new_status');
  expect(await alignT3(new Runner().run, PS_015, db, waiting)).toBe('busy');
  setRuns(db, { completedAt: '2026-11-04T11:48:15.816Z' });
  expect(await alignT3(new Runner().run, PS_015, db, waiting)).toBe('restarted');
});

test('a long wait is written down for the hub and cleared on restart', async () => {
  const db = runsDb('running');
  await alignT3(new Runner().run, PS_015, db, waiting);
  const first = JSON.parse(readFileSync(waiting, 'utf8')) as { installed: string; running: string; since: number };
  expect([first.installed, first.running]).toEqual(['0.1.6', '0.1.5']);
  await alignT3(new Runner().run, PS_015, db, waiting);
  expect((JSON.parse(readFileSync(waiting, 'utf8')) as { since: number }).since).toBe(first.since);
  setRuns(db, { status: 'completed' });
  expect(await alignT3(new Runner().run, PS_015, db, waiting)).toBe('restarted');
  expect(existsSync(waiting)).toBe(false);
});

test("the Python updater's waiting file keeps its since", () => {
  // as agent-updater wrote it: json.dump, no spaces after the separators it leaves out, a float since
  writeFileSync(join(dir, 'w.json'), '{"installed": "0.1.6", "running": "0.1.5", "since": 1794000000.25}');
  noteWaiting('0.1.5', '0.1.6', join(dir, 'w.json'), 1795000000);
  expect(JSON.parse(readFileSync(join(dir, 'w.json'), 'utf8'))).toEqual({
    installed: '0.1.6',
    running: '0.1.5',
    since: 1794000000.25,
  });
});

test('an unreadable database counts as busy', async () => {
  const r = new Runner();
  expect(await alignT3(r.run, PS_015, join(dir, 'missing.db'), waiting)).toBe('busy');
  expect(r.restarted).toEqual([]);
});

test('the same version or an unknown one leaves T3 alone', async () => {
  const db = runsDb();
  let r = new Runner('t3 v0.1.5');
  expect(await alignT3(r.run, PS_015, db, waiting)).toBe('current');
  r = new Runner();
  expect(await alignT3(r.run, 'no t3 here\n', db, waiting)).toBe('unknown');
  expect(r.restarted).toEqual([]);
});

const SIX: Settings = { hours: 6, waitHours: 4, onBusy: 'defer' };

test('installs only when due and never when off', async () => {
  const stamp = join(dir, 'stamp');
  expect(due(SIX, Date.now() / 1000, stamp)).toBe(true);
  const r = new Runner();
  await updateTools(r.run, stamp, FEEDS, [], join(dir, 'tools.json'));
  expect(r.calls[0]?.at(-1)).toContain('tidy_tools');
  expect(r.calls[0]?.slice(0, 2)).toEqual(['nice', '-n']);
  expect(due(SIX, Date.now() / 1000, stamp)).toBe(false);
  expect(due(SIX, Date.now() / 1000 + 6 * 3600 + 1, stamp)).toBe(true);
  rmSync(stamp);
  expect(due({ ...SIX, hours: 0 }, Date.now() / 1000, stamp)).toBe(false);
});

test.each([
  ['t3 v0.1.6', '0.1.6'],
  ['0.2.0-beta.1\n', '0.2.0-beta.1'],
  ['', ''],
])('version parsing %p', (text, want) => {
  expect(version(text)).toBe(want);
});

test('settings come from the environment with their defaults', () => {
  expect(settingsFrom({})).toEqual({ hours: 6, waitHours: 4, onBusy: 'defer' });
  expect(settingsFrom({ AGENTLAB_UPDATE_HOURS: '0', AGENTLAB_ON_BUSY: 'resume' }).onBusy).toBe('resume');
  expect(settingsFrom({ AGENTLAB_UPDATE_HOURS: '12' }).hours).toBe(12);
});

class Clock {
  t = 1_000_000;
  now = (): number => this.t;
}

test('waits while busy, then restarts once idle', async () => {
  const db = t3Db(join(dir, 's.db'), { runs: [{ run: 'r1', thread: 't1', status: 'running' }] });
  const clock = new Clock();
  const r = new Runner();
  const waiter = new Waiter(SIX, join(dir, 'waiter.json'), clock.now);
  expect(await waiter.step(r.run, PS_015, db, waiting)).toBe('busy');
  clock.t += 3600;
  expect(await waiter.step(r.run, PS_015, db, waiting)).toBe('busy');
  setRuns(db, { status: 'completed' });
  expect(await waiter.step(r.run, PS_015, db, waiting)).toBe('restarted');
  expect(r.restarted.length).toBe(1);
});

test('defers at the end of the window, also across restarts of the worker', async () => {
  const db = t3Db(join(dir, 's.db'), { runs: [{ run: 'r1', thread: 't1', status: 'running' }] });
  const clock = new Clock();
  const r = new Runner();
  const state = join(dir, 'waiter.json');
  expect(await new Waiter(SIX, state, clock.now).step(r.run, PS_015, db, waiting)).toBe('busy');
  clock.t += 4 * 3600;
  expect(await new Waiter(SIX, state, clock.now).step(r.run, PS_015, db, waiting)).toBe('deferred');
  clock.t += 60;
  expect(await new Waiter(SIX, state, clock.now).step(r.run, PS_015, db, waiting)).toBe('deferred');
  expect(r.restarted).toEqual([]);
});

test('resume restarts and leaves the cut-off turns to T3', async () => {
  const db = t3Db(join(dir, 's.db'), {
    runs: [
      { run: 'r1', thread: 't1', status: 'running' },
      { run: 'r2', thread: 't2', status: 'running' },
      { run: 'r3', thread: 't3', status: 'completed' },
      { run: 'r4', thread: 't1', status: 'running' },
    ],
  });
  const clock = new Clock();
  const r = new Runner();
  const waiter = new Waiter({ ...SIX, onBusy: 'resume' }, join(dir, 'waiter.json'), clock.now);
  expect(await waiter.step(r.run, PS_015, db, waiting)).toBe('busy');
  clock.t += 4 * 3600;
  expect(await waiter.step(r.run, PS_015, db, waiting)).toBe('resumed');
  expect(r.restarted.length).toBe(1);
  expect(r.calls.some((c) => c.includes('send'))).toBe(false); // nothing is said to the chats
});

test('the pool moves to a newer TeamClaude only while idle, and is left alone when not running', async () => {
  const started = join(dir, 'pool-version');
  const pool: Exec = (cmd) =>
    Promise.resolve({ code: 0, stdout: cmd.at(-1) === 'teamclaude --version' ? 'teamclaude 2.1.0' : '' });
  expect(await alignPool(pool, runsDb(), started)).toBe('unknown');
  writeFileSync(started, 'teamclaude 2.0.9\n');
  const calls: string[][] = [];
  const recording: Exec = (cmd) => {
    calls.push([...cmd]);
    return pool(cmd);
  };
  expect(
    await alignPool(
      recording,
      t3Db(join(dir, 'busy.db'), { runs: [{ run: 'r', thread: 't', status: 'running' }] }),
      started,
    ),
  ).toBe('busy');
  expect(await alignPool(recording, runsDb('completed'), started)).toBe('restarted');
  expect(calls.at(-1)).toEqual([...SUPERVISOR, 'restart', 'pool']);
  writeFileSync(started, 'teamclaude 2.1.0\n');
  expect(await alignPool(pool, runsDb(), started)).toBe('current');
});
