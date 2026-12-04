// The host's safeguards apply owns: the autoheal timer (replacing a hand-made one), the services' memory reservation
// and the watchdog; idempotent, and a dry run only says what it would do.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '../src/config.ts';
import * as doctor from '../src/doctor.ts';
import * as earlyoom from '../src/earlyoom.ts';
import { Checks } from '../src/health.ts';
import * as guards from '../src/safeguards.ts';
import * as util from '../src/util.ts';
import { OUT, Plan } from '../src/util.ts';
import { quiet, tempDir } from './helpers.ts';

let done: () => void = () => undefined;
let dir = '';
const original = { ...guards.files };
const cfg = { data: '/srv/agentlab' };

beforeEach(() => {
  quiet();
  const [d, cleanup] = tempDir();
  done = cleanup;
  dir = d;
  for (const key of Object.keys(guards.files) as (keyof typeof guards.files)[]) {
    guards.files[key] = join(d, key);
  }
});

afterEach(() => {
  mock.restore();
  Object.assign(guards.files, original);
  done();
});

// A host whose timer is (or isn't) on, and whether it has a watchdog device; the commands it got.
function hostWith(state: { timer: boolean; watchdog?: boolean }): string[][] {
  const calls: string[][] = [];
  spyOn(guards.host, 'timerActive').mockImplementation(() => state.timer);
  spyOn(guards.host, 'timerEnabled').mockImplementation(() => state.timer);
  spyOn(guards.machine, 'hasWatchdog').mockImplementation(() => state.watchdog ?? true);
  spyOn(util, 'run').mockImplementation((cmd) => {
    calls.push(cmd);
    if (cmd.join(' ') === 'systemctl enable --now agentlab-autoheal.timer') state.timer = true;
    return [0, ''];
  });
  return calls;
}

test('the script restarts a container unhealthy for 6 checks and records it for the watcher', () => {
  const text = guards.script(cfg);
  expect(text).toContain('docker ps -q --filter health=unhealthy');
  expect(text).toContain('-ge 6 ]');
  expect(text).toContain('docker restart -t 30');
  expect(text).toContain('log=/srv/agentlab/hub/watch/autoheal.jsonl');
  expect(guards.service()).toContain('MemoryMax=128M');
  expect(guards.timer()).toContain('OnUnitActiveSec=1min');
  expect(guards.reserve()).toContain('MemoryLow=6G');
});

test('the script writes one JSON line per restart', () => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // a docker with one container unhealthy for 7 checks
  writeFileSync(
    join(bin, 'docker'),
    '#!/bin/bash\ncase "$1 $2" in\n"ps -q") echo abc ;;\n"inspect -f") case "$3" in *Failing*) echo 7 ;; *) echo /jellyfin ;; esac ;;\nesac\n',
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const log = join(dir, 'data', 'hub', 'watch', 'autoheal.jsonl');
  writeFileSync(join(dir, 'heal'), guards.script({ data: join(dir, 'data') }));
  const p = Bun.spawnSync(['bash', join(dir, 'heal')], {
    env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` },
  });
  expect(p.stdout.toString()).toContain('restarting jellyfin: unhealthy, 7 failed checks in a row');
  const line = JSON.parse(readFileSync(log, 'utf8').trim()) as Record<string, unknown>;
  expect(line).toMatchObject({ container: 'jellyfin', streak: 7, ok: true });
  expect(typeof line['at']).toBe('number');
});

test('apply replaces the hand-made autoheal, writes its own and turns the timer on; again changes nothing', async () => {
  const calls = hostWith({ timer: false });
  writeFileSync(guards.files.handTimer, '[Timer]\n');
  writeFileSync(guards.files.handService, '[Service]\n');
  writeFileSync(guards.files.handScript, '#!/bin/bash\n');
  await guards.ensureAutoheal(cfg, new Plan(false));
  for (const f of [guards.files.handTimer, guards.files.handService, guards.files.handScript]) {
    expect(existsSync(f)).toBe(false);
  }
  expect(readFileSync(guards.files.script, 'utf8')).toBe(guards.script(cfg));
  expect(readFileSync(guards.files.timer, 'utf8')).toBe(guards.timer());
  expect(calls).toEqual([
    ['systemctl', 'disable', '--now', 'homelab-autoheal.timer'],
    ['systemctl', 'daemon-reload'],
    ['systemctl', 'enable', '--now', 'agentlab-autoheal.timer'],
  ]);
  calls.length = 0;
  OUT.changes = [];
  await guards.ensureAutoheal(cfg, new Plan(false));
  expect(calls).toEqual([]);
  expect(OUT.changes).toEqual([]);
});

test('the reservation replaces the set-property drop-in with agentlab’s and applies it now', async () => {
  const calls = hostWith({ timer: true });
  writeFileSync(guards.files.handReserve, '[Slice]\nMemoryLow=6442450944\n');
  await guards.ensureReserve(new Plan(false));
  expect(existsSync(guards.files.handReserve)).toBe(false);
  expect(readFileSync(guards.files.reserve, 'utf8')).toBe(guards.reserve());
  expect(calls).toEqual([
    ['systemctl', 'daemon-reload'],
    ['systemctl', 'set-property', '--runtime', 'system.slice', 'MemoryLow=6G'],
  ]);
  calls.length = 0;
  await guards.ensureReserve(new Plan(false));
  expect(calls).toEqual([]);
});

test('a Linux host gets the watchdog (softdog without a device); WSL is left to the Windows watchdog', async () => {
  const calls = hostWith({ timer: true, watchdog: false });
  await guards.ensureWatchdog(new Plan(false), true);
  expect(calls).toEqual([]);
  expect(OUT.changes).toEqual([]);
  await guards.ensureWatchdog(new Plan(false), false);
  expect(readFileSync(guards.files.watchdog, 'utf8')).toContain('RuntimeWatchdogSec=30s');
  expect(readFileSync(guards.files.softdog, 'utf8')).toBe(guards.SOFTDOG);
  expect(calls).toEqual([
    ['modprobe', 'softdog'],
    ['systemctl', 'daemon-reexec'],
  ]);
  calls.length = 0;
  await guards.ensureWatchdog(new Plan(false), false);
  expect(calls).toEqual([]);
});

test('doctor checks each safeguard and the nightly backups', () => {
  const data = join(dir, 'data');
  const c = { ...cfg, data, backups: { enabled: true, keep_days: 14, time: '03:30' } } as unknown as Cluster;
  writeFileSync(guards.files.script, guards.script(c));
  spyOn(doctor.host, 'active').mockImplementation(() => true);
  spyOn(doctor.host, 'show').mockImplementation((unit, prop) => (prop === 'MemoryLow' ? '6442450944' : '30s'));
  spyOn(doctor.host, 'read').mockImplementation((path) =>
    path === earlyoom.files.config ? earlyoom.render() : readFileSync(path, 'utf8'),
  );
  const checks = new Checks();
  doctor.safeguards(c, checks);
  expect(checks.items.filter((i) => !i.ok)).toEqual([]);
  expect(checks.items.map((i) => i.id)).toContain('services-reserve');

  const today = new Date('2026-12-05T12:00:00Z');
  const none = new Checks();
  doctor.backups(c, none, today);
  expect(none.items[0]).toMatchObject({ id: 'backups', ok: false, severity: 'warning' });
  mkdirSync(join(data, 'backups', '2026-12-05'), { recursive: true });
  const fresh = new Checks();
  doctor.backups(c, fresh, today);
  expect(fresh.items[0]).toMatchObject({ id: 'backups', ok: true });
  expect(fresh.items[0]?.message).toContain('2026-12-05');
});

test('a dry run on a hand-made host says each step and does nothing', async () => {
  const calls = hostWith({ timer: false });
  writeFileSync(guards.files.handTimer, '[Timer]\n');
  writeFileSync(guards.files.handReserve, '[Slice]\n');
  await guards.ensure(cfg, new Plan(true), true);
  expect(calls).toEqual([]);
  expect(existsSync(guards.files.handTimer)).toBe(true);
  expect(existsSync(guards.files.script)).toBe(false);
  expect(OUT.changes.map((c) => [c.change.split(' (')[0]?.split(':')[0], c.done])).toEqual([
    ['replace the hand-made homelab-autoheal timer with agentlab-autoheal', false],
    [`write ${guards.files.script}`, false],
    [`write ${guards.files.service}`, false],
    [`write ${guards.files.timer}`, false],
    ['reload systemd', false],
    ['enable and start agentlab-autoheal.timer', false],
    [`remove ${guards.files.handReserve}`, false],
    [`write ${guards.files.reserve}`, false],
    ['reload systemd and apply MemoryLow=6G to system.slice now', false],
  ]);
});
