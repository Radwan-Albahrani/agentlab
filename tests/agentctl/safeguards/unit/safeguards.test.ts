// The host's safeguards apply owns: the autoheal timer, zram and (on WSL) the cache trim, each replacing a hand-made one,
// the services' memory reservation and the watchdog; idempotent, a dry run only says what it would do, and doctor
// reports what it observed.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '#agentctl/src/core/config.ts';
import * as earlyoom from '#agentctl/src/features/safeguards/utils/earlyoom.ts';
import { Checks } from '#agentctl/src/features/stacks/utils/health.ts';
import * as guards from '#agentctl/src/features/safeguards/utils/safeguards.ts';
import * as util from '#agentctl/src/core/util.ts';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import * as wslhost from '#agentctl/src/features/safeguards/utils/wslhost.ts';
import { doctorWith } from '#tests/agentctl/support/doctor.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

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

// A host whose units are (or aren't) on, and whether it has a watchdog device; the commands it got.
function hostWith(state: { timer: boolean; watchdog?: boolean }): string[][] {
  const calls: string[][] = [];
  const on = new Set(
    state.timer
      ? [`${guards.AUTOHEAL}.timer`, `${guards.ZRAM}.service`, `${guards.CACHE_TRIM}.timer`, `${guards.FSTRIM}.timer`]
      : [],
  );
  spyOn(guards.host, 'active').mockImplementation((unit) => on.has(unit));
  spyOn(guards.host, 'enabled').mockImplementation((unit) => on.has(unit));
  spyOn(guards.host, 'ramBytes').mockImplementation(() => 32 * 2 ** 30);
  spyOn(guards.machine, 'hasWatchdog').mockImplementation(() => state.watchdog ?? true);
  spyOn(util, 'run').mockImplementation((cmd) => {
    calls.push(cmd);
    if (cmd.slice(0, 3).join(' ') === 'systemctl enable --now') on.add(cmd[3] ?? '');
    return [0, ''];
  });
  return calls;
}

test('the script restarts a container unhealthy for 6 checks and records it for the watcher', () => {
  const text = guards.script(cfg);
  expect(text).toContain('docker ps --filter health=unhealthy');
  expect(text).toContain('-ge 6 ]');
  expect(text).toContain('docker restart -t 30');
  expect(text).toContain('log=/srv/agentlab/hub/watch/autoheal.jsonl');
  expect(guards.service()).toContain('MemoryMax=128M');
  expect(guards.timer()).toContain('OnUnitActiveSec=1min');
  expect(guards.reserve()).toContain('MemoryLow=6G');
});

test('the script writes one JSON line per restart, and leaves the checks’ own containers alone', () => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // a docker with two containers unhealthy for 7 checks: jellyfin, and a check's throwaway hub (labelled agentlab.check)
  writeFileSync(
    join(bin, 'docker'),
    '#!/bin/bash\ncase "$1 $2" in\n"ps --filter") printf "abc \\ndef 1\\n" ;;\n"inspect -f") case "$3" in *Failing*) echo 7 ;; *) [ "$4" = abc ] && echo /jellyfin || echo /agentlab-hub-test-1-0 ;; esac ;;\nesac\n',
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const log = join(dir, 'data', 'hub', 'watch', 'autoheal.jsonl');
  writeFileSync(join(dir, 'heal'), guards.script({ data: join(dir, 'data') }));
  const p = Bun.spawnSync(['bash', join(dir, 'heal')], {
    env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` },
  });
  expect(p.stdout.toString()).toContain('restarting jellyfin: unhealthy, 7 failed checks in a row');
  expect(p.stdout.toString()).not.toContain('agentlab-hub-test');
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

test('zram is a quarter of the RAM, at most 8 GiB, and leaves a zram swap already on alone', () => {
  expect(guards.zramSize(8 * 2 ** 30)).toBe('2048M');
  expect(guards.zramSize(32 * 2 ** 30)).toBe('8192M');
  expect(guards.zramSize(128 * 2 ** 30)).toBe('8192M');
  const text = guards.zramScript(16 * 2 ** 30);
  expect(text).toContain("if ! grep -q '^/\\(dev/\\)\\?zram' /proc/swaps; then");
  expect(text).toContain('--size 4096M');
  expect(text).toContain('swapon -p 100 /dev/zram$n');
  expect(guards.zramService()).toContain('MemorySwapMax=0');
  expect(guards.zramService()).toContain('WantedBy=multi-user.target');
  const p = Bun.spawnSync(['bash', '-n', '-c', text]);
  expect(p.exitCode).toBe(0);
});

test('the cache trim drops the cache only above 4 GiB and logs what it released', () => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // a free whose cache column drops from 6000 MB to 1500 MB; the script's drop_caches write goes to a file here
  writeFileSync(
    join(bin, 'free'),
    `#!/bin/bash\nf=${dir}/ran; if [ -e $f ]; then c=1500; else c=6000; touch $f; fi\necho "Mem: 1 2 3 4 $c 6"\n`,
  );
  writeFileSync(join(bin, 'sync'), '#!/bin/bash\n');
  for (const f of ['free', 'sync']) chmodSync(join(bin, f), 0o755);
  const text = guards.trimScript().replace('/proc/sys/vm/drop_caches', join(dir, 'drop'));
  writeFileSync(join(dir, 'trim'), text);
  const p = Bun.spawnSync(['bash', join(dir, 'trim')], {
    env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` },
  });
  expect(p.exitCode).toBe(0);
  expect(readFileSync(join(dir, 'drop'), 'utf8').trim()).toBe('1');
  expect(readFileSync(guards.files.trimLog, 'utf8')).toMatch(
    /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d cache 6000 MB -> 1500 MB: released 4500 MB\n$/,
  );
  expect(guards.trimTimer()).toContain('OnUnitActiveSec=15min');
});

test('apply replaces the hand-made zram and cache trim with its own; the trim only on WSL', async () => {
  const calls = hostWith({ timer: false });
  for (const f of [
    guards.files.handZramService,
    guards.files.handZramScript,
    guards.files.handTrimTimer,
    guards.files.handTrimService,
    guards.files.handTrimScript,
  ]) {
    writeFileSync(f, 'x\n');
  }
  await guards.ensureCacheTrim(new Plan(false), false);
  expect(calls).toEqual([]);
  await guards.ensureZram(new Plan(false));
  await guards.ensureCacheTrim(new Plan(false), true);
  for (const f of Object.entries(guards.files).filter(([k]) => /^hand(Zram|Trim)/.test(k))) {
    expect(existsSync(f[1])).toBe(false);
  }
  expect(readFileSync(guards.files.zramScript, 'utf8')).toBe(guards.zramScript(32 * 2 ** 30));
  expect(readFileSync(guards.files.trimScript, 'utf8')).toBe(guards.trimScript());
  expect(calls).toEqual([
    ['systemctl', 'disable', '--now', 'homelab-zram.service'],
    ['systemctl', 'daemon-reload'],
    ['systemctl', 'enable', '--now', 'agentlab-zram.service'],
    ['systemctl', 'disable', '--now', 'homelab-cache-trim.timer'],
    ['systemctl', 'daemon-reload'],
    ['systemctl', 'enable', '--now', 'agentlab-cache-trim.timer'],
  ]);
  calls.length = 0;
  OUT.changes = [];
  await guards.ensureZram(new Plan(false));
  await guards.ensureCacheTrim(new Plan(false), true);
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

test('doctor checks each safeguard and the nightly backups', async () => {
  const data = join(dir, 'data');
  const c = {
    ...cfg,
    data,
    backups: { enabled: true, keep_days: 14, time: '03:30' },
    storage: { budget: '100G' },
  } as unknown as Cluster;
  writeFileSync(guards.files.script, guards.script(c));
  writeFileSync(guards.files.journald, guards.journald());
  writeFileSync(guards.files.dockerDaemon, guards.daemonJson('{}', '8GB') ?? '');
  writeFileSync(guards.files.fstrimLog, `${Math.floor(Date.now() / 1000)} ok; /: 1 GiB trimmed\n`);
  spyOn(wslhost, 'isWsl').mockReturnValue(false);
  const read = (path: string): string | undefined =>
    ({
      [earlyoom.files.config]: earlyoom.render(),
      '/proc/swaps': 'Filename Type Size Used Priority\n/dev/zram0 partition 8388604 286244 100\n',
      '/sys/block/zram0/comp_algorithm': 'lzo [lzo-rle] zstd\n',
      '/sys/block/zram0/mm_stat': '283291648 86775968 93200384 0 1572605952 607 111881 365 56587\n',
    })[path] ?? readFileSync(path, 'utf8');
  const { safeguards, storage } = doctorWith({
    util: { isRoot: Effect.succeed(true) },
    probe: {
      active: () => Effect.succeed(true),
      show: (_unit, prop) => Effect.succeed(prop === 'MemoryLow' ? '6442450944' : '30s'),
      read: (path) => Effect.succeed(read(path)),
    },
  });
  const checks = new Checks();
  await Effect.runPromise(safeguards.safeguards(c, checks));
  expect(checks.items.filter((i) => !i.ok)).toEqual([]);
  expect(checks.items.map((i) => i.id)).toEqual([
    'earlyoom',
    'autoheal',
    'services-reserve',
    'zram',
    'journald',
    'buildkit-gc',
    'fstrim',
    'watchdog',
  ]);
  expect(checks.items.find((i) => i.id === 'zram')?.message).toBe(
    'zram0: 8.0 GiB compressed swap on (lzo-rle), holding 270 MiB in 83 MiB',
  );

  const today = new Date('2026-12-05T12:00:00Z');
  const none = new Checks();
  await Effect.runPromise(storage.backups(c, none, today));
  expect(none.items[0]).toMatchObject({ id: 'backups', ok: false, severity: 'warning' });
  mkdirSync(join(data, 'backups', '2026-12-05'), { recursive: true });
  const fresh = new Checks();
  await Effect.runPromise(storage.backups(c, fresh, today));
  expect(fresh.items[0]).toMatchObject({ id: 'backups', ok: true });
  expect(fresh.items[0]?.message).toContain('2026-12-05');
  expect(fresh.items[1]).toMatchObject({ id: 'backups-size', ok: true });
  expect(fresh.items[1]?.message).toContain('of their 3.2 GB cap (1 set)');
});

test('doctor says what it saw: no zram swap, a hand-made one, and the cache trim’s last run and release', async () => {
  const units = new Set(['agentlab-cache-trim.timer']);
  const files: Record<string, string> = { '/proc/swaps': 'Filename Type Size Used Priority\n' };
  const props: Record<string, string> = {};
  const { safeguards } = doctorWith({
    probe: {
      active: (unit) => Effect.succeed(units.has(unit)),
      read: (path) => Effect.succeed(files[path]),
      show: (_unit, prop) => Effect.succeed(props[prop] ?? ''),
    },
  });
  const check = async (run: (c: Checks) => Effect.Effect<void, unknown>): Promise<{ ok: boolean; message: string }> => {
    const c = new Checks();
    await Effect.runPromise(run(c));
    return { ok: c.items[0]?.ok ?? false, message: c.items[0]?.message ?? '' };
  };
  expect(await check(safeguards.zram)).toEqual({
    ok: false,
    message: 'no zram swap is on (agentlab-zram.service is not active)',
  });
  files['/proc/swaps'] += '/zram0 partition 8388604 0 100\n';
  expect((await check(safeguards.zram)).ok).toBe(false);
  expect((await check(safeguards.zram)).message).toEndWith('but not from agentlab-zram.service');
  units.add('agentlab-zram.service');
  expect((await check(safeguards.zram)).ok).toBe(true);

  files['/proc/uptime'] = '3600.5 100.0\n';
  props['ExecMainExitTimestampMonotonic'] = String(3000 * 1e6);
  props['ExecMainStatus'] = '0';
  files[guards.files.trimLog] =
    '2026-12-05 01:20:39 cache 8528 MB -> 3336 MB: released 5192 MB\n2026-12-05 01:37:06 cache 15592 MB -> 3667 MB: released 11925 MB\n';
  expect(await check(safeguards.cacheTrim)).toEqual({
    ok: true,
    message:
      'agentlab-cache-trim.timer is active: last ran 10 min ago (exit 0); last released 11925 MB at 2026-12-05 01:37:06 (cache 15592 -> 3667 MB)',
  });
  props['ExecMainExitTimestampMonotonic'] = String(600 * 1e6); // 50 minutes ago: the timer stopped firing
  expect((await check(safeguards.cacheTrim)).ok).toBe(false);
  props['ExecMainExitTimestampMonotonic'] = '0';
  delete files[guards.files.trimLog];
  expect(await check(safeguards.cacheTrim)).toEqual({
    ok: false,
    message: `agentlab-cache-trim.timer is active: has not run since boot (up 60 min; first run 10 min after boot); no release logged yet in ${guards.files.trimLog}`,
  });
});

test('a dry run on a hand-made host says each step and does nothing', async () => {
  const calls = hostWith({ timer: false });
  writeFileSync(guards.files.handTimer, '[Timer]\n');
  writeFileSync(guards.files.handReserve, '[Slice]\n');
  writeFileSync(guards.files.handZramService, '[Service]\n');
  writeFileSync(guards.files.handTrimTimer, '[Timer]\n');
  await guards.ensure(resolve(), new Plan(true), true);
  expect(calls).toEqual([]);
  expect(existsSync(guards.files.handTimer)).toBe(true);
  expect(existsSync(guards.files.handZramService)).toBe(true);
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
    ['replace the hand-made homelab-zram swap with agentlab-zram', false],
    [`write ${guards.files.zramScript}`, false],
    [`write ${guards.files.zramService}`, false],
    ['reload systemd', false],
    ['enable and start agentlab-zram.service', false],
    ['replace the hand-made homelab-cache-trim timer with agentlab-cache-trim', false],
    [`write ${guards.files.trimScript}`, false],
    [`write ${guards.files.trimService}`, false],
    [`write ${guards.files.trimTimer}`, false],
    ['reload systemd', false],
    ['enable and start agentlab-cache-trim.timer', false],
    [`write ${guards.files.journald}`, false],
    ['restart systemd-journald', false],
    [`set BuildKit's GC in ${guards.files.dockerDaemon}`, false],
    [`write ${guards.files.fstrimScript}`, false],
    [`write ${guards.files.fstrimService}`, false],
    [`write ${guards.files.fstrimTimer}`, false],
    ['reload systemd', false],
    ['enable and start agentlab-fstrim.timer', false],
  ]);
  expect(existsSync(guards.files.journald)).toBe(false);
  expect(existsSync(guards.files.dockerDaemon)).toBe(false);
});

test('the journal is capped at 500M: a hand-made size drop-in is replaced, journald restarts only for a new limit', async () => {
  const calls = hostWith({ timer: true });
  writeFileSync(guards.files.handJournald, '[Journal]\nSystemMaxUse=500M\n');
  await guards.ensureJournald(new Plan(false));
  expect(existsSync(guards.files.handJournald)).toBe(false);
  expect(readFileSync(guards.files.journald, 'utf8')).toBe(guards.journald());
  expect(calls).toEqual([]); // the limit it had already
  await guards.ensureJournald(new Plan(false));
  expect(calls).toEqual([]);
  writeFileSync(guards.files.journald, '[Journal]\nSystemMaxUse=4G\n');
  await guards.ensureJournald(new Plan(false));
  expect(calls).toEqual([['systemctl', 'restart', 'systemd-journald']]);
  // one that sets more than the size is the admin's: left, with a warning when it would outrank ours
  writeFileSync(guards.files.handJournald, '[Journal]\nSystemMaxUse=2G\nStorage=persistent\n');
  await guards.ensureJournald(new Plan(false));
  expect(existsSync(guards.files.handJournald)).toBe(true);
  expect(OUT.warnings.join('\n')).toContain('outranks');
});

test("BuildKit's GC is set in daemon.json at the build cache's cap, every other setting kept, Docker never restarted", async () => {
  const calls = hostWith({ timer: true });
  const c = resolve();
  const live = {
    'log-driver': 'json-file',
    runtimes: { 'sysbox-runc': { path: '/usr/bin/sysbox-runc' } },
    builder: { gc: { enabled: true, defaultKeepStorage: '10GB' } },
  };
  writeFileSync(guards.files.dockerDaemon, JSON.stringify(live, null, 2));
  expect(guards.keepStorage(4 * 2 ** 30)).toBe('4GB');
  expect(guards.keepStorage(2 ** 30 + 2 ** 29)).toBe('1536MB');
  await guards.ensureBuildkitGc(c, new Plan(false));
  const got = JSON.parse(readFileSync(guards.files.dockerDaemon, 'utf8')) as Record<string, unknown>;
  expect(got).toEqual({ ...live, builder: { gc: { enabled: true, defaultKeepStorage: '8GB' } } });
  expect(calls).toEqual([]);
  OUT.changes = [];
  await guards.ensureBuildkitGc(c, new Plan(false));
  expect(OUT.changes).toEqual([]);
  writeFileSync(guards.files.dockerDaemon, '{ not json');
  await guards.ensureBuildkitGc(c, new Plan(false));
  expect(readFileSync(guards.files.dockerDaemon, 'utf8')).toBe('{ not json');
  expect(OUT.warnings.join('\n')).toContain('is not valid JSON');
});

test("the daily trim covers / and agentlab's disks, and logs each run", () => {
  const c = resolve(BASE, { storage__pool_size: '50G' });
  expect(guards.trimPaths(c)).toEqual(['/', '/srv/agentlab/agents']);
  expect(guards.fstrimService()).toContain('Slice=agentlab.slice');
  expect(guards.fstrimService()).toContain('MemorySwapMax=0');
  expect(guards.fstrimTimer()).toContain('OnUnitActiveSec=1d');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'mountpoint'), `#!/bin/bash\n[ "$2" = / ]\n`);
  writeFileSync(join(bin, 'fstrim'), '#!/bin/bash\necho "$2: 1.5 GiB (1610612736 bytes) trimmed on /dev/sde"\n');
  for (const f of ['mountpoint', 'fstrim']) chmodSync(join(bin, f), 0o755);
  writeFileSync(join(dir, 'fstrim'), guards.fstrimScript(guards.trimPaths(c)));
  const p = Bun.spawnSync(['bash', join(dir, 'fstrim')], {
    env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` },
  });
  expect(p.exitCode).toBe(0);
  expect(readFileSync(guards.files.fstrimLog, 'utf8')).toMatch(
    /^\d+ ok; \/: 1\.5 GiB \(1610612736 bytes\) trimmed on \/dev\/sde\n$/,
  );
});

test('doctor checks the journal, BuildKit’s GC and that the trim ran ok in the last 2 days', async () => {
  const c = resolve();
  const units = new Set([`${guards.FSTRIM}.timer`]);
  const now = 1_800_000_000;
  spyOn(util.clock, 'now').mockReturnValue(now);
  const files: Record<string, string> = {
    [guards.files.journald]: guards.journald(),
    [guards.files.dockerDaemon]: '{"builder": {"gc": {"enabled": true, "defaultKeepStorage": "8GB"}}}',
    [guards.files.fstrimLog]: `${now - 3600} ok; /: 1 GiB trimmed\n`,
    '/proc/uptime': '7200.0 1.0\n',
  };
  const { safeguards } = doctorWith({
    probe: { active: (unit) => Effect.succeed(units.has(unit)), read: (path) => Effect.succeed(files[path]) },
  });
  const checks = async (): Promise<Record<string, boolean>> => {
    const ch = new Checks();
    await Effect.runPromise(safeguards.diskGuards(c, ch));
    return Object.fromEntries(ch.items.map((i) => [i.id, i.ok]));
  };
  expect(await checks()).toEqual({ journald: true, 'buildkit-gc': true, fstrim: true });
  files[guards.files.dockerDaemon] = '{"builder": {"gc": {"enabled": true, "defaultKeepStorage": "10GB"}}}';
  files[guards.files.fstrimLog] += `${now - 3 * 86400} ok; /: 1 GiB trimmed\n`;
  delete files[guards.files.journald];
  expect(await checks()).toEqual({ journald: false, 'buildkit-gc': false, fstrim: false });
  files[guards.files.fstrimLog] = `${now - 60} failed; /: fstrim: the discard operation is not supported\n`;
  expect((await checks())['fstrim']).toBe(false);
});
