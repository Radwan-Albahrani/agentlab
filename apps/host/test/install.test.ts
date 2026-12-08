// Ported from host/tests/test_host.py: PickPackage, HostTunnel, SysboxInstall (host/install's shell steps, which stay
// shell), ExampleCluster, and agentlab-mount-storage.
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ClusterJson } from '@agentlab/platform/cluster';
import { binds, mountStorage, units } from '../src/mount-storage.ts';
import { pathsOf } from '../src/settings.ts';
import type { Run } from '../src/run.ts';

const REPO = join(import.meta.dir, '..', '..', '..');
const INSTALL = join(REPO, 'host', 'install');
const hasInstall = existsSync(INSTALL); // the check's copy of the workspace has no host/ folder

// A folder with fake commands that log their calls; [PATH, the calls file].
function fakeBin(commands: Record<string, string>): { path: string; calls: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'install-'));
  const calls = join(dir, 'calls');
  mkdirSync(join(dir, 'bin'));
  for (const [name, body] of Object.entries(commands)) {
    const file = join(dir, 'bin', name);
    writeFileSync(file, `#!/bin/bash\n${body.replaceAll('$CALLS', calls)}\n`);
    chmodSync(file, 0o755);
  }
  return { path: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`, calls, dir };
}

function bash(line: string, path: string): { code: number; out: string } {
  const p = Bun.spawnSync(['bash', '-c', line], { env: { ...process.env, PATH: path } });
  return { code: p.exitCode, out: p.stdout.toString() };
}

const callsOf = (file: string): string[] =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];

describe.skipIf(!hasInstall)('pick_package (lib.sh), under pipefail with an apt-cache that keeps writing (#17)', () => {
  function pick(policy: Record<string, string>): { code: number; out: string } {
    const cases = Object.entries(policy)
      .map(([pkg, c]) => `  ${pkg}) echo "${pkg}:"; echo "  Candidate: ${c}"; seq 1 200000;;`)
      .join('\n');
    const bin = fakeBin({ 'apt-cache': `case "$2" in\n${cases}\nesac` });
    // ls() stubbed so no apt-get update runs
    return bash(
      `source "${join(INSTALL, 'lib.sh')}"; ls() { :; }; pick_package openjdk-21-jre-headless openjdk-25-jre-headless openjdk-17-jre-headless`,
      bin.path,
    );
  }

  test('finds the first available despite a long policy', () => {
    for (let i = 0; i < 5; i += 1) {
      const out = pick({ 'openjdk-21-jre-headless': '21.0.13+9-1~deb13u2', 'openjdk-25-jre-headless': '25.0.5' });
      expect([out.code, out.out.trim()]).toEqual([0, 'openjdk-21-jre-headless']);
    }
  });

  test('skips packages without a candidate', () => {
    const out = pick({ 'openjdk-21-jre-headless': '(none)', 'openjdk-25-jre-headless': '25.0.5+8-1~deb13u1' });
    expect(out.out.trim()).toBe('openjdk-25-jre-headless');
  });

  test('none available', () => {
    expect(pick({ 'openjdk-21-jre-headless': '(none)' }).code).toBe(1);
  });
});

describe.skipIf(!hasInstall)("the host's own cloudflared (40-cloudflared.sh)", () => {
  function retire(unitText: string): { out: string; calls: string[] } {
    const bin = fakeBin({ systemctl: 'echo "systemctl $*" >> $CALLS\nexit 0' });
    const unit = join(bin.dir, 'cloudflared.service');
    writeFileSync(unit, unitText);
    const ran = bash(`source "${join(INSTALL, '40-cloudflared.sh')}" && retire_host_tunnel "${unit}"`, bin.path);
    expect(ran.code).toBe(0);
    return { out: ran.out, calls: callsOf(bin.calls) };
  }

  test('ours stops', () => {
    const { out, calls } = retire(
      `ExecStart=/bin/sh -c 'TUNNEL_TOKEN="$(cat /srv/agentlab/secrets/cloudflare-tunnel.token)" exec x'`,
    );
    expect(calls).toContain('systemctl disable -q --now cloudflared');
    expect(out).toContain('host cloudflared stopped');
  });

  test("someone else's stays", () => {
    const { out, calls } = retire('ExecStart=/usr/bin/cloudflared tunnel run --token-file /etc/other/token');
    expect(calls.filter((c) => c.includes('disable'))).toEqual([]);
    expect(out).toBe('');
  });
});

describe.skipIf(!hasInstall)("Sysbox's old drop-in (20-sysbox.sh)", () => {
  function remove(text?: string): { out: string; calls: string[]; dropin: string } {
    const bin = fakeBin({ systemctl: 'echo "systemctl $*" >> $CALLS' });
    const dropin = join(bin.dir, 'sysbox-mgr.service.d', 'agentlab.conf');
    mkdirSync(dirname(dropin));
    if (text !== undefined) writeFileSync(dropin, text);
    const ran = bash(`source "${join(INSTALL, '20-sysbox.sh')}" && remove_old_dropin "${dropin}"`, bin.path);
    expect(ran.code).toBe(0);
    return { out: ran.out, calls: callsOf(bin.calls), dropin };
  }

  test('the old drop-in goes and Sysbox restarts', () => {
    const { out, calls, dropin } = remove(
      '[Service]\nExecStart=\nExecStart=/usr/bin/sysbox-mgr --subid-range-size 262144\n',
    );
    expect(existsSync(dropin)).toBe(false);
    expect(existsSync(dirname(dropin))).toBe(false);
    expect(calls).toEqual(['systemctl daemon-reload', 'systemctl restart sysbox']);
    expect(out).toContain('removed');
  });

  test("someone else's drop-in stays", () => {
    const { out, calls, dropin } = remove('[Service]\nEnvironment=FOO=1\n');
    expect(existsSync(dropin)).toBe(true);
    expect([out, calls]).toEqual(['', []]);
  });

  test('nothing to do without one', () => {
    const { out, calls } = remove();
    expect([out, calls]).toEqual(['', []]);
  });

  test('no sysbox-mgr options are written', () => {
    expect(readFileSync(join(INSTALL, '20-sysbox.sh'), 'utf8')).not.toContain('ExecStart=');
  });
});

const example = join(REPO, 'cluster.example.json');
test.skipIf(!existsSync(example))("the host reads agentctl's cluster.json (cluster.example.json)", () => {
  const cfg = ClusterJson.parse(JSON.parse(readFileSync(example, 'utf8')));
  expect(cfg.data).toBe('/srv/agentlab');
  expect(cfg.agents[0]?.path).toBe('/srv/agentlab/agents/admin');
  expect(pathsOf(cfg.data).socket).toBe('/srv/agentlab/hub/host.sock');
});

describe('boot-time mounts (agentlab-mount-storage)', () => {
  test('the shared pool, or one image per person', () => {
    expect(units({ data: '/d', storage: { mode: 'shared', pool_size: '200g', pool_image: '/d/pool.img' } })).toEqual([
      ['/d/pool.img', '/d/agents'],
    ]);
    expect(units({ data: '/d', storage: { mode: 'shared', pool_size: '' } })).toEqual([]);
    expect(
      units({
        data: '/d',
        storage: { mode: 'per-person' },
        agents: [
          { storage_unit: '/d/people/sara' },
          { storage_unit: '/d/people/sara' },
          { storage_unit: '/d/people/omar' },
          {},
        ],
      }),
    ).toEqual([
      ['/d/disks/omar.img', '/d/people/omar'],
      ['/d/disks/sara.img', '/d/people/sara'],
    ]);
  });

  test('mounts what is not mounted, btrfs compressed; a missing or mid-shrink image fails the unit', async () => {
    const data = mkdtempSync(join(tmpdir(), 'mount-'));
    mkdirSync(join(data, 'disks'));
    for (const n of ['amy', 'ben', 'cal', 'dan']) writeFileSync(join(data, 'disks', `${n}.img`), '');
    writeFileSync(join(data, 'disks', 'ben.img.shrink-undo'), '');
    const cluster = join(data, 'cluster.json');
    const people = ['amy', 'ben', 'cal', 'dan', 'eve'].map((n) => ({ storage_unit: join(data, 'people', n) }));
    writeFileSync(cluster, JSON.stringify({ data, storage: { mode: 'per-person' }, agents: people }));
    const calls: string[][] = [];
    const run: Run = (cmd) => {
      calls.push([...cmd]);
      if (cmd[0] === 'blkid')
        return Promise.resolve({ code: 0, out: cmd.at(-1)?.endsWith('amy.img') ? 'btrfs' : 'ext4' });
      if (cmd[0] === 'mount' && cmd.at(-1)?.endsWith('cal')) return Promise.resolve({ code: 32, out: 'wrong fs type' });
      return Promise.resolve({ code: 0, out: '' });
    };
    const said: string[] = [];
    const warned: string[] = [];
    const code = await mountStorage(
      cluster,
      run,
      (l) => said.push(l),
      (l) => warned.push(l),
      (p) => p.endsWith('dan'),
    );
    expect(code).toBe(1);
    expect(calls.filter((c) => c[0] === 'mount' || c[0] === 'modprobe')).toEqual([
      ['modprobe', 'btrfs'],
      ['mount', '-o', 'loop,noatime,compress=zstd:1', join(data, 'disks', 'amy.img'), join(data, 'people', 'amy')],
      ['mount', '-o', 'loop,noatime', join(data, 'disks', 'cal.img'), join(data, 'people', 'cal')],
    ]);
    expect(said).toEqual([
      `mounted ${join(data, 'disks', 'amy.img')} at ${join(data, 'people', 'amy')}`,
      `${join(data, 'disks', 'cal.img')}: wrong fs type`,
    ]);
    expect(warned).toEqual([
      `${join(data, 'disks', 'ben.img')} was mid-shrink: run agentctl apply, which checks it and rolls it back if needed`,
      `${join(data, 'disks', 'eve.img')} missing: run agentctl apply`,
    ]);
    expect(existsSync(join(data, 'people', 'amy'))).toBe(true);
  });

  test('no cluster.json, nothing to mount', async () => {
    const said: string[] = [];
    expect(
      await mountStorage(
        '/nonexistent/cluster.json',
        () => Promise.reject(new Error('no')),
        (l) => said.push(l),
        () => undefined,
      ),
    ).toBe(0);
    expect(said[0]).toStartWith('no cluster.json');
  });
});

describe("boot-time binds of the folders kept in the agents' pool", () => {
  test('after the pool: each folder agentctl moved into it, bound where it belongs', async () => {
    const data = mkdtempSync(join(tmpdir(), 'bind-'));
    try {
      mkdirSync(join(data, 'agents', '.agentlab', 'host-agent'), { recursive: true });
      const pool = { mode: 'shared', pool_size: '100G', pool_image: join(data, 'pool.img') };
      const cfg = { data, storage: pool, host_agent: { folder: join(data, 'hostagent') } };
      // the backups are not in the pool yet; nothing at all without a pool image
      expect(binds(cfg)).toEqual([[join(data, 'agents', '.agentlab', 'host-agent'), join(data, 'hostagent')]]);
      expect(binds({ ...cfg, storage: { mode: 'shared', pool_size: '' } })).toEqual([]);
      const cluster = join(data, 'cluster.json');
      writeFileSync(cluster, JSON.stringify(cfg));
      const calls: string[][] = [];
      const run: Run = (cmd) => {
        calls.push([...cmd]);
        return Promise.resolve({ code: 0, out: '' });
      };
      const said: string[] = [];
      const pooled = (p: string): boolean => p === join(data, 'agents');
      expect(
        await mountStorage(
          cluster,
          run,
          (l) => said.push(l),
          () => undefined,
          pooled,
        ),
      ).toBe(0);
      expect(calls).toEqual([
        ['mount', '--bind', join(data, 'agents', '.agentlab', 'host-agent'), join(data, 'hostagent')],
      ]);
      expect(said).toEqual([`bound ${join(data, 'agents', '.agentlab', 'host-agent')} at ${join(data, 'hostagent')}`]);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});
