// Safe updates: the update machine, the heavy-work guard, and the last good release a failed deploy goes back to.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as safe from '../src/safeupdate.ts';
import { Failed } from '../src/util.ts';
import { quiet, tempDir } from './helpers.ts';

let done: () => void = () => undefined;
let dir = '';
const original = safe.releases.dir;

beforeEach(() => {
  quiet();
  [dir, done] = tempDir();
  safe.releases.dir = dir;
});

afterEach(() => {
  mock.restore();
  safe.releases.dir = original;
  delete process.env['AGENTLAB_RELEASE_FROM'];
  done();
});

const IDLE = { pressure: 'some avg10=0.50 avg60=0.10\n', meminfo: 'MemTotal: 1000 kB\nMemAvailable: 600 kB\n' };

function host(h: { checks?: string[]; units?: string[]; pressure?: string; meminfo?: string; self?: string }): void {
  spyOn(safe.probe, 'checkContainers').mockImplementation(() => h.checks ?? []);
  spyOn(safe.probe, 'poolUnits').mockImplementation(() => h.units ?? []);
  spyOn(safe.probe, 'pressure').mockImplementation(() => h.pressure ?? IDLE.pressure);
  spyOn(safe.probe, 'meminfo').mockImplementation(() => h.meminfo ?? IDLE.meminfo);
  spyOn(safe.probe, 'self').mockImplementation(() => h.self ?? '');
}

function release(name: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, '.built'), '');
}

describe('Machine', () => {
  test('a healthy update: checking, deploying, verifying, done', () => {
    const p = new safe.Progress();
    expect(p.send({ type: 'clear' })).toBe('deploying');
    expect(p.send({ type: 'deployed' })).toBe('verifying');
    expect(p.send({ type: 'healthy' })).toBe('done');
    expect(p.steps.map((s) => s.state)).toEqual(['checking', 'deploying', 'verifying', 'done']);
  });

  test('an unhealthy one rolls back; a move the machine does not list throws', () => {
    expect(safe.next('verifying', { type: 'unhealthy' })).toBe('rollingBack');
    expect(safe.next('deploying', { type: 'unhealthy' })).toBe('rollingBack');
    expect(safe.next('rollingBack', { type: 'rolledBack' })).toBe('rolledBack');
    expect(safe.next('rollingBack', { type: 'rollbackFailed' })).toBe('failed');
    expect(() => safe.next('done', { type: 'unhealthy' })).toThrow(Failed);
    expect(() => safe.next('checking', { type: 'healthy' })).toThrow(Failed);
    expect(() => safe.next('waiting', { type: 'refuse' })).toThrow(Failed);
  });

  test('every move is saved with its reason', () => {
    const saved: string[] = [];
    const p = new safe.Progress((x) => saved.push(x.state));
    p.send({ type: 'heavy' }, 'a check runs');
    p.send({ type: 'gaveUp' }, 'still');
    expect(saved).toEqual(['waiting', 'postponed']);
    expect(p.steps.at(-1)).toMatchObject({ state: 'postponed', why: 'still' });
  });
});

describe('HeavyWork', () => {
  test('check containers, agentlab job units (not its own) and low memory each count', () => {
    host({
      checks: ['agentlab-check-tests-1'],
      units: ['agentlab-host-agent.service', 'docker-abc.scope', 'agentlab-job-9-1.service', 'run-u42.service'],
      self: 'agentlab-job-9-1.service',
      meminfo: 'MemTotal: 1000 kB\nMemAvailable: 50 kB\n',
    });
    expect(safe.heavyWork()).toEqual([
      '1 check container (agentlab-check-tests-1)',
      'agentlab jobs run-u42.service',
      'only 5% of memory available (under 10%)',
    ]);
  });

  test('a quiet host has none; memory pressure alone is heavy', () => {
    host({ units: ['agentlab-host-agent.service', 'docker-abc.scope'] });
    expect(safe.heavyWork()).toEqual([]);
    expect(safe.memoryShort('some avg10=31.20 avg60=4\nfull avg10=1\n', IDLE.meminfo)).toBe(
      'memory pressure 31.2% (over 20%)',
    );
  });

  test('its own unit is read from /proc/self/cgroup', () => {
    expect(safe.ownUnit('0::/agentlab.slice/agentlab-job-update-1.service\n')).toBe('agentlab-job-update-1.service');
    expect(safe.ownUnit('0::/user.slice/user-0.slice/session-1.scope\n')).toBe('session-1.scope');
    expect(safe.ownUnit('')).toBe('');
  });
});

describe('Guard', () => {
  test('by hand, heavy work refuses; --force deploys anyway', async () => {
    host({ checks: ['agentlab-check-x'] });
    expect(await safe.guard(new safe.Progress(), { scheduled: false, force: false })).toBe('refused');
    expect(await safe.guard(new safe.Progress(), { scheduled: false, force: true })).toBe('deploying');
  });

  test('scheduled, it waits for the heavy work to end', async () => {
    let looks = 0;
    host({});
    spyOn(safe.probe, 'checkContainers').mockImplementation(() => (looks++ < 2 ? ['agentlab-check-x'] : []));
    const slept: number[] = [];
    const p = new safe.Progress();
    const state = await safe.guard(p, {
      scheduled: true,
      force: false,
      sleep: (s) => {
        slept.push(s);
        return Promise.resolve();
      },
      now: () => 0,
    });
    expect(state).toBe('deploying');
    expect(slept).toEqual([safe.HEAVY_EVERY_S, safe.HEAVY_EVERY_S]);
    expect(p.steps.map((s) => s.state)).toEqual(['checking', 'waiting', 'deploying']);
  });

  test('scheduled, still heavy at the end of the wait: postponed to the next run', async () => {
    host({ units: ['agentlab-convert-pool.service'] });
    let t = 0;
    const state = await safe.guard(new safe.Progress(), {
      scheduled: true,
      force: false,
      sleep: (s) => {
        t += s;
        return Promise.resolve();
      },
      now: () => t,
    });
    expect(state).toBe('postponed');
    expect(t).toBeGreaterThanOrEqual(safe.HEAVY_WAIT_S);
  });
});

describe('Releases', () => {
  test('markGood links the current release and clears a hold on another one', () => {
    release('a-none');
    symlinkSync('a-none', join(dir, 'current'));
    writeFileSync(join(dir, 'held'), 'b-none\n');
    expect(safe.goodRelease()).toBeNull();
    expect(safe.markGood()).toBe('a-none');
    expect(readlinkSync(join(dir, 'good'))).toBe('a-none');
    expect(safe.goodRelease()).toBe('a-none');
    expect(existsSync(join(dir, 'held'))).toBe(false);
  });

  test('a rollback goes to the last good release, else the one the update started from, never the failed one', () => {
    release('good-none');
    release('from-none');
    release('bad-none');
    symlinkSync('bad-none', join(dir, 'current'));
    expect(safe.rollbackTarget()).toBeNull();
    expect(safe.rollbackTarget('from-none')).toBe('from-none');
    expect(safe.rollbackTarget('bad-none')).toBeNull();
    symlinkSync('good-none', join(dir, 'good'));
    expect(safe.rollbackTarget('from-none')).toBe('good-none');
  });

  test('rollBack re-links current, holds the failed release and applies the good one', () => {
    release('good-none');
    release('bad-none');
    symlinkSync('bad-none', join(dir, 'current'));
    symlinkSync('good-none', join(dir, 'good'));
    const applied: string[] = [];
    spyOn(safe.rollbackRun, 'apply').mockImplementation((name, config) => {
      applied.push(`${name} ${config}`);
      return [0, ''];
    });
    expect(safe.rollBack('/etc/agentlab/cluster.toml')).toEqual({ to: 'good-none', error: '' });
    expect(readlinkSync(join(dir, 'current'))).toBe('good-none');
    expect(readFileSync(join(dir, 'held'), 'utf8')).toBe('bad-none\n');
    expect(safe.heldRelease()).toBe('bad-none');
    expect(applied).toEqual(['good-none /etc/agentlab/cluster.toml']);
  });

  test('nothing to go back to: rollBack says so and changes nothing', () => {
    release('only-none');
    symlinkSync('only-none', join(dir, 'current'));
    expect(safe.rollBack('/c.toml')).toEqual({ to: '', error: 'no earlier healthy release to go back to' });
    expect(readlinkSync(join(dir, 'current'))).toBe('only-none');
  });

  test('a failed apply of the good release is reported', () => {
    release('good-none');
    release('bad-none');
    symlinkSync('bad-none', join(dir, 'current'));
    symlinkSync('good-none', join(dir, 'good'));
    spyOn(safe.rollbackRun, 'apply').mockImplementation(() => [3, '']);
    expect(safe.rollBack('/c.toml')).toEqual({ to: 'good-none', error: 'apply of good-none failed (exit 3)' });
  });
});
