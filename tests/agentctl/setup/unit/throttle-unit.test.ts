// The throttle's systemd unit as host/install/70-units.sh renders it: its sandbox, the folders it may write against the
// folders the code writes, and an apply that says when a unit does not stay up. The script runs for real over a folder
// of units of its own, with systemctl, journalctl and sleep faked in a folder on PATH.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cpusOf, poolCpuSet } from '@agentlab/platform/cluster';
import { pathsOf } from '#backend/src/core/utils/host-settings.ts';
import { onlineCpus } from '#agentctl/src/core/config.ts';
import { REPO } from '#agentctl/src/core/util.ts';
import { stepVars } from '#agentctl/src/features/setup/utils/install.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { SPOOL_DIR } from '@agentlab/platform/requests/spool';

let tmp = '';
let cleanup: () => void = () => undefined;

const HOST_UNITS = ['agentlab-disks', 'agentlab-queue', 'agentlab-throttle', 'agentlab-watch'].map(
  (u) => `${u}.service`,
);

// every directive of the sandbox, by value (ReadWritePaths and ProtectHome are checked on their own)
const SANDBOX: Record<string, string> = {
  NoNewPrivileges: 'yes',
  ProtectSystem: 'strict',
  PrivateTmp: 'yes',
  PrivateDevices: 'yes',
  ProtectKernelTunables: 'yes',
  ProtectKernelModules: 'yes',
  ProtectKernelLogs: 'yes',
  ProtectControlGroups: 'yes',
  ProtectClock: 'yes',
  ProtectHostname: 'yes',
  RestrictSUIDSGID: 'yes',
  RestrictRealtime: 'yes',
  RestrictNamespaces: 'yes',
  RestrictAddressFamilies: 'AF_UNIX',
  LockPersonality: 'yes',
  SystemCallArchitectures: 'native',
};

// systemctl as a host answers it: every call logged; `restarts-<unit>` is its NRestarts, `inactive-<unit>` makes
// is-active fail and `norestart-<unit>` makes its restart fail
const SYSTEMCTL = `#!/bin/sh
echo "$*" >> "$FAKE_DIR/calls"
case "$1" in
  show) cat "$FAKE_DIR/restarts-$5" 2>/dev/null || echo 0 ;;
  is-active) [ ! -e "$FAKE_DIR/inactive-$3" ] ;;
  restart) [ ! -e "$FAKE_DIR/norestart-$2" ] ;;
esac
`;

beforeEach(() => {
  [tmp, cleanup] = tempDir('agentctl-throttle-unit-');
  quiet();
  mkdirSync(join(tmp, 'bin'));
  mkdirSync(join(tmp, 'fake'));
  mkdirSync(join(tmp, 'units'));
  writeFileSync(join(tmp, 'bin', 'systemctl'), SYSTEMCTL);
  writeFileSync(join(tmp, 'bin', 'journalctl'), '#!/bin/sh\necho "$2: Failed to set up mount namespacing"\n');
  writeFileSync(join(tmp, 'bin', 'sleep'), '#!/bin/sh\n');
  for (const f of ['systemctl', 'journalctl', 'sleep']) chmodSync(join(tmp, 'bin', f), 0o755);
});

afterEach(() => {
  cleanup();
});

const cluster = (data = `${tmp}/data`, extra = '') =>
  resolve(`${BASE.replace('data = "/srv/agentlab"', `data = "${data}"`)}${extra}`);

// 70-units.sh over this install's variables; `dry` says what it would write, the rest writes into tmp/units
function runUnits(cfg: ReturnType<typeof cluster>, dry = false) {
  const done = Bun.spawnSync(['bash', join(REPO, 'host', 'install', '70-units.sh')], {
    env: {
      PATH: `${join(tmp, 'bin')}:${process.env['PATH'] ?? ''}`,
      ...stepVars(cfg, `${tmp}/cluster.toml`),
      AGENTLAB_UNITS_DIR: join(tmp, 'units'),
      AGENTLAB_DISKS_SCRIPT: join(tmp, 'agentlab-disks'),
      FAKE_DIR: join(tmp, 'fake'),
      ...(dry ? { AGENTLAB_DRY: '1' } : {}),
    },
  });
  const lines = (text: Uint8Array): string[] => new TextDecoder().decode(text).trimEnd().split('\n');
  return { rc: done.exitCode, out: lines(done.stdout), err: lines(done.stderr) };
}

const calls = (): string[] =>
  readFileSync(join(tmp, 'fake', 'calls'), 'utf8')
    .trimEnd()
    .split('\n');
const unitText = (): string => readFileSync(join(tmp, 'units', 'agentlab-throttle.service'), 'utf8');
const directives = (text: string): Map<string, string> =>
  new Map(
    text
      .split('\n')
      .filter((l) => /^[A-Z][A-Za-z]+=/.test(l))
      .map((l): [string, string] => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
const writable = (text: string): string[] =>
  (directives(text).get('ReadWritePaths') ?? '').split(' ').map((p) => p.replace(/^-/, ''));
const under = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

describe('the memory pool of the agents', () => {
  test('ends a runaway at its cap: hardly any room to crawl below it, and a part of the swap at most', () => {
    expect(runUnits(cluster()).rc).toBe(0);
    const slice = directives(readFileSync(join(tmp, 'units', 'agentlab.slice'), 'utf8'));
    const bytes = (key: string): number => Number(slice.get(key));
    expect(bytes('MemoryHigh') / bytes('MemoryMax')).toBeCloseTo(0.98, 3);
    expect(bytes('MemorySwapMax') / bytes('MemoryMax')).toBeCloseTo(1 / 6, 3);
  });

  const slice = (limits = ''): Map<string, string> => {
    expect(runUnits(cluster(`${tmp}/data`, limits && `\n[limits]\n${limits}\n`)).rc).toBe(0);
    return directives(readFileSync(join(tmp, 'units', 'agentlab.slice'), 'utf8'));
  };

  test("weighs less than the host's slices and leaves them a CPU, both as [limits] says", () => {
    const by = slice();
    expect(by.get('CPUWeight')).toBe('20');
    expect(by.get('AllowedCPUs')).toBe(poolCpuSet('auto', onlineCpus()));
    expect(by.has('CPUQuota')).toBe(false);
    const set = slice('agents_cpu_weight = 50\nhost_cpu_reserve = "0"');
    expect([set.get('CPUWeight'), set.get('AllowedCPUs')]).toEqual(['50', '']);
  });

  test('keeps a CPU for the host from 4 CPUs on, or as many as it is told, and never takes the last', () => {
    const host = (n: number): number[] => cpusOf(`0-${n - 1}`);
    expect([2, 3, 4, 6, 64].map((n) => poolCpuSet('auto', host(n)))).toEqual(['', '', '0-2', '0-4', '0-62']);
    // whole CPUs: a fraction rounds up
    expect(['0', '2', '1.5', '8'].map((r) => poolCpuSet(r, host(6)))).toEqual(['', '0-3', '0-3', '0']);
    expect(poolCpuSet('1', cpusOf('0-1,4-7'))).toBe('0-1,4-6'); // offline CPUs in between
  });

  test('takes a config without the CPU keys, and names a bad one', () => {
    const { limits } = cluster();
    expect([limits.agents_cpu_weight, limits.host_cpu_reserve, limits.throttle.cpu_psi_max]).toEqual([20, 'auto', 80]);
    expect(cluster(`${tmp}/data`, '\n[limits]\nhost_cpu_reserve = 2\n').limits.host_cpu_reserve).toBe('2');
    for (const bad of ['agents_cpu_weight = 0', 'host_cpu_reserve = "one"', 'throttle_cpu_psi_max = 101']) {
      expect(() => cluster(`${tmp}/data`, `\n[limits]\n${bad}\n`)).toThrow(bad.split(' ')[0]);
    }
  });
});

describe('the throttle unit', () => {
  test('is rendered with its whole sandbox, and the two folders the sandbox binds exist', () => {
    const cfg = cluster();
    expect(runUnits(cfg).rc).toBe(0);
    const unit = directives(unitText());
    for (const [key, value] of Object.entries(SANDBOX)) expect([key, unit.get(key)]).toEqual([key, value]);
    expect(unit.get('ProtectHome')).toBe('yes');
    expect(unitText()).not.toMatch(/@[A-Z_]+@/);
    // the limits it had are still there
    expect([unit.get('MemoryHigh'), unit.get('MemoryMax'), unit.get('Nice'), unit.get('Restart')]).toEqual([
      '256M',
      '512M',
      '-5',
      'always',
    ]);
    const paths = pathsOf(cfg.data);
    for (const folder of [paths.watch, paths.throttle]) expect(existsSync(folder)).toBe(true);
  });

  test.each([
    ['shared', ''],
    ['per-person', '\n[storage]\nmode = "per-person"\n'],
  ])('may write every folder the throttle writes (%s mode)', (_mode, storage) => {
    const cfg = cluster(`${tmp}/data`, storage);
    runUnits(cfg);
    const entries = writable(unitText());
    const paths = pathsOf(cfg.data);
    // the broker's folders: the learned peaks, and the watcher's folder the host program converts at its start
    expect(entries).toContain(paths.throttle);
    expect(entries).toContain(paths.watch);
    // each agent's spool, where the cluster puts the agent
    expect(cfg.agents.length).toBeGreaterThan(0);
    for (const agent of cfg.agents) {
      const spool = join(agent.path, 'home', SPOOL_DIR);
      expect([spool, entries.some((folder) => under(spool, folder))]).toEqual([spool, true]);
    }
    // and nothing wider than a folder of the data folder
    for (const folder of entries) expect(folder.startsWith(`${cfg.data}/`)).toBe(true);
  });

  test('keeps /home and /root readable only when the data folder is under them', () => {
    const protect = (data: string): string | undefined => {
      writeFileSync(join(tmp, 'units', 'agentlab-throttle.service'), '');
      const { out } = runUnits(cluster(data), true);
      return out.find((l) => l.includes('ProtectHome='))?.trim();
    };
    expect(protect('/srv/agentlab')).toBe('+ProtectHome=yes');
    expect(protect('/home/boss/agentlab')).toBe('+ProtectHome=read-only');
    expect(protect('/root/agentlab')).toBe('+ProtectHome=read-only');
    expect(protect('/homelab/agentlab')).toBe('+ProtectHome=yes');
  });

  test('is restarted onto its new sandbox, and the apply is quiet when it stays up', () => {
    const cfg = cluster();
    const first = runUnits(cfg);
    expect([first.rc, first.out.at(-1)]).toEqual([0, 'ok: agentlab units enabled']);
    expect(calls()).toContain('daemon-reload');
    for (const unit of HOST_UNITS) expect(calls()).toContain(`restart ${unit}`);
    expect(calls().indexOf('daemon-reload')).toBeLessThan(calls().indexOf('restart agentlab-throttle.service'));
    // nothing changed and every unit runs: no restart, no wait
    writeFileSync(join(tmp, 'fake', 'calls'), '');
    expect(runUnits(cfg).rc).toBe(0);
    expect(calls().filter((c) => c.startsWith('restart'))).toEqual([]);
  });

  test('a unit that dies after its start is named with its log, and the others are still restarted', () => {
    writeFileSync(join(tmp, 'fake', 'restarts-agentlab-throttle.service'), '2\n');
    const { rc, out } = runUnits(cluster());
    expect(rc).toBe(1);
    expect(out.at(-1)).toBe(
      'FAILED: agentlab-throttle.service did not stay up (journalctl -u agentlab-throttle.service)',
    );
    expect(out).toContain('agentlab-throttle.service: Failed to set up mount namespacing');
    expect(out).not.toContain('ok: agentlab units enabled');
    for (const unit of HOST_UNITS) expect(calls()).toContain(`restart ${unit}`);
  });

  test('a unit that fails to start is named once, and the one after it is still restarted', () => {
    writeFileSync(join(tmp, 'fake', 'norestart-agentlab-throttle.service'), '');
    writeFileSync(join(tmp, 'fake', 'inactive-agentlab-throttle.service'), '');
    const { rc, out } = runUnits(cluster());
    expect(rc).toBe(1);
    expect(out.at(-1)).toBe(
      'FAILED: agentlab-throttle.service did not stay up (journalctl -u agentlab-throttle.service)',
    );
    expect(calls()).toContain('restart agentlab-watch.service');
  });
});
