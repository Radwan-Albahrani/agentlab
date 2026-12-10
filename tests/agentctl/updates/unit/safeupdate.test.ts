// Safe updates: the update machine, the heavy-work guard, and the last good release a failed deploy goes back to.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as safe from '#agentctl/src/features/updates/utils/safeupdate.ts';
import * as deploy from '#agentctl/src/features/stacks/utils/deploy.ts';
import * as health from '#agentctl/src/features/stacks/utils/health.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { Failed } from '#agentctl/src/utils/util.ts';
import { quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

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

function host(h: { units?: string[]; pressure?: string; meminfo?: string; self?: string }): void {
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
  test('agentlab job units (not its own) and low memory each count', () => {
    host({
      units: ['agentlab-host-agent.service', 'docker-abc.scope', 'agentlab-job-9-1.service', 'run-u42.service'],
      self: 'agentlab-job-9-1.service',
      meminfo: 'MemTotal: 1000 kB\nMemAvailable: 50 kB\n',
    });
    expect(safe.heavyWork()).toEqual(['agentlab jobs run-u42.service', 'only 5% of memory available (under 10%)']);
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
    host({ units: ['agentlab-convert-pool.service'] });
    expect(await safe.guard(new safe.Progress(), { scheduled: false, force: false })).toBe('refused');
    expect(await safe.guard(new safe.Progress(), { scheduled: false, force: true })).toBe('deploying');
  });

  test('a running storage scan neither refuses nor holds an update; the deploy stops it', async () => {
    host({ units: ['agentlab-watch-scan.service'] });
    const stopped: string[][] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      stopped.push(cmd);
      return [0, ''];
    });
    expect(safe.heavyWork()).toEqual([]);
    const by = new safe.Progress();
    expect(await safe.guard(by, { scheduled: false, force: false })).toBe('deploying');
    expect(by.steps.map((s) => s.state)).toEqual(['checking', 'deploying']);
    const timed = new safe.Progress();
    const state = await safe.guard(timed, {
      scheduled: true,
      force: false,
      sleep: () => Promise.reject(new Error('must not wait')),
    });
    expect(state).toBe('deploying');
    expect(timed.steps.map((s) => s.state)).toEqual(['checking', 'deploying']);
    expect(stopped).toEqual([
      ['systemctl', 'stop', 'agentlab-watch-scan'],
      ['systemctl', 'stop', 'agentlab-watch-scan'],
    ]);
  });

  test('no scan running: nothing is stopped', async () => {
    host({});
    const run = spyOn(util, 'run').mockImplementation(() => [0, '']);
    expect(await safe.guard(new safe.Progress(), { scheduled: false, force: false })).toBe('deploying');
    expect(run).not.toHaveBeenCalled();
  });

  test('a disk conversion still holds the update while a scan runs', async () => {
    host({ units: ['agentlab-watch-scan.service', 'agentlab-convert-pool.service'] });
    const run = spyOn(util, 'run').mockImplementation(() => [0, '']);
    expect(await safe.guard(new safe.Progress(), { scheduled: false, force: false })).toBe('refused');
    expect(run).not.toHaveBeenCalled();
  });

  test('scheduled, it waits for the heavy work to end', async () => {
    let looks = 0;
    host({});
    spyOn(safe.probe, 'poolUnits').mockImplementation(() => (looks++ < 2 ? ['agentlab-job-7-1.service'] : []));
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

  test('a release built for mounts is restarted onto first, before its apply; one from before is applied alone', () => {
    release('good-none');
    release('bad-none');
    symlinkSync('bad-none', join(dir, 'current'));
    symlinkSync('good-none', join(dir, 'good'));
    const ran: string[] = [];
    spyOn(safe.rollbackRun, 'apply').mockImplementation((name) => {
      ran.push(`apply ${name}`);
      return [0, ''];
    });
    spyOn(safe.rollbackRun, 'reload').mockImplementation((name) => {
      ran.push(`reload ${name}`);
      return [0, ''];
    });
    expect(safe.rollBack('/c.toml').to).toBe('good-none');
    expect(ran).toEqual(['apply good-none']); // built before mounts: no .layout
    rmSync(join(dir, 'current'));
    symlinkSync('bad-none', join(dir, 'current'));
    writeFileSync(join(dir, 'good-none', '.layout'), '2\n');
    ran.length = 0;
    expect(safe.rollBack('/c.toml')).toEqual({ to: 'good-none', error: '' });
    expect(ran).toEqual(['reload good-none', 'apply good-none']);
  });

  test("a rollback's commands run under the lock this update holds, whichever process of it they start from", () => {
    release('good-none');
    const seen: (string | undefined)[] = [];
    spyOn(util, 'run').mockImplementation((_cmd, opts) => {
      seen.push(opts?.env?.[util.LOCK_HOLDER_ENV]);
      return [0, ''];
    });
    safe.rollbackRun.command('good-none', 'reload', '/c.toml');
    safe.rollbackRun.apply('good-none', '/c.toml');
    const holder = String(util.lockPid() || process.pid);
    expect(seen).toEqual([holder, holder]);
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

describe('Services', () => {
  // the host as servicesDown reads it: units and containers started at `started` (seconds), all up
  function up(started: number | null): number[] {
    const waits: number[] = [];
    spyOn(deploy, 'containers').mockImplementation((_cfg, stack) => [`c-${stack}`]);
    spyOn(health, 'serviceState').mockImplementation(() => ['healthy', '']);
    spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd[1] === 'show') return [0, started === null ? '' : `@${started}\n`];
      if (cmd[1] === 'inspect') {
        const at = started === null ? '0001-01-01T00:00:00Z' : new Date(started * 1000).toISOString();
        return [
          0,
          cmd
            .slice(4)
            .map(() => at)
            .join('\n'),
        ];
      }
      return [0, ''];
    });
    return waits;
  }
  const sleeper =
    (waits: number[]) =>
    (s: number): Promise<void> => {
      waits.push(s);
      return Promise.resolve();
    };

  test('a service restarted 4 s ago is waited for until it has been up 10 s; long-running ones are not', async () => {
    const cfg = resolve();
    let waits = up(1000);
    expect(await safe.servicesDown(cfg, sleeper(waits), () => 1004)).toBe('');
    expect(waits).toEqual([safe.SETTLE_S - 4]);
    mock.restore();
    waits = up(1000);
    expect(await safe.servicesDown(cfg, sleeper(waits), () => 5000)).toBe('');
    expect(waits).toEqual([]);
  });

  test('a container an in-place restart already saw stay up is not waited for', async () => {
    const waits = up(1000);
    expect(
      await safe.servicesDown(resolve(), sleeper(waits), () => 1004, ['c-agentlab-core', 'c-agentlab-docket']),
    ).toBe('');
    expect(waits).toEqual([safe.SETTLE_S - 4]); // the host units started at the same moment: they are still waited for
  });

  test('when no start time can be read, the whole wait, as before', async () => {
    const waits = up(null);
    expect(await safe.servicesDown(resolve(), sleeper(waits), () => 5000)).toBe('');
    expect(waits).toEqual([safe.SETTLE_S]);
  });
});
