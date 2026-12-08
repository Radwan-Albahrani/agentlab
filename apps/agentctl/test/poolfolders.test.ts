// The folders kept in the agents' pool (the host agent's, the backups): the plan apply makes, the move with every
// command faked, the copy check with a real rsync, and doctor.
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as config from '../src/config.ts';
import * as disks from '../src/disks.ts';
import { Checks } from '../src/health.ts';
import * as hostagent from '../src/hostagent.ts';
import * as pf from '../src/poolfolders.ts';
import * as util from '../src/util.ts';
import { OUT, Plan } from '../src/util.ts';
import { ONE, quiet, resolve, tempDir } from './helpers.ts';

const GIB = 2 ** 30;
const SYSTEMD = pf.io.systemd;

afterEach(() => {
  mock.restore();
  pf.io.systemd = SYSTEMD;
  quiet();
});

function pooled(d: string, sections: Record<string, unknown> = {}): config.Cluster {
  return resolve(ONE, {
    cluster__data: d,
    storage__pool_size: '100G',
    storage__budget: '100G',
    host_agent__enabled: true,
    host_agent__port: 7181,
    ...sections,
  });
}

// a host agent under `d` whose folder holds its files (a sign-in, an SSH key), the backups none yet
function holding(d: string): config.Cluster {
  const cfg = pooled(d);
  const home = cfg.host_agent.home;
  mkdirSync(`${home}/.claude`, { recursive: true });
  writeFileSync(`${home}/.claude/.credentials.json`, '{}');
  mkdirSync(`${home}/.ssh`);
  writeFileSync(`${home}/.ssh/id_ed25519`, 'key');
  return cfg;
}

const hostAgentOf = (cfg: config.Cluster): pf.PoolFolder => pf.folders(cfg)[0] as pf.PoolFolder;

// a mounted btrfs pool with room, the tools, nothing in the way; `bytes` in each folder; units under `d`
function roomy(d: string, bytes: number): void {
  quiet();
  pf.io.systemd = `${d}/systemd`;
  spyOn(disks.io, 'isMount').mockImplementation((p) => p === `${d}/agents`);
  spyOn(pf.io, 'poolFs').mockReturnValue('btrfs');
  spyOn(util, 'which').mockReturnValue('/usr/bin/tool');
  spyOn(pf.io, 'mountsInside').mockReturnValue([]);
  spyOn(pf.io, 'holders').mockReturnValue([]);
  spyOn(pf.io, 'jobActive').mockReturnValue(false);
  spyOn(pf.io, 'unitActive').mockReturnValue(true);
  spyOn(pf.io, 'bytes').mockReturnValue(bytes);
  spyOn(disks.io, 'usage').mockReturnValue({ size: 100 * GIB, used: 46 * GIB, avail: 53 * GIB });
}

describe('Which folders, and where', () => {
  test("the host agent's folder (while it is on) and the backups, each a subvolume in the pool", () => {
    const cfg = pooled('/d');
    const ha = hostAgentOf(cfg);
    expect(pf.folders(cfg).map((f) => [f.name, f.path, f.sub, f.unit])).toEqual([
      ['host-agent', '/d/hostagent', '/d/agents/.agentlab/host-agent', hostagent.UNIT],
      ['backups', '/d/backups', '/d/agents/.agentlab/backups', ''],
    ]);
    expect(ha.keys).toContain('home/.claude/.credentials.json');
    expect(ha.keys).toContain(`home/${hostagent.T3_DB}`);
    expect(ha.keys).toContain('home/.ssh');
    expect(pf.beforePool(ha)).toBe('/d/hostagent.before-pool');
    expect(pf.folders(pooled('/d', { host_agent__enabled: false })).map((f) => f.name)).toEqual(['backups']);
  });

  test('only on a shared pool image, mounted and btrfs', () => {
    const [d, done] = tempDir();
    try {
      roomy(d, 0);
      expect(pf.notInPool(pooled(d))).toBe('');
      expect(pf.notInPool(pooled(d, { storage__pool_size: '' }))).toBe(
        "the agents' storage is not a shared pool image ([storage] pool_size)",
      );
      spyOn(pf.io, 'poolFs').mockReturnValue('ext4');
      expect(pf.notInPool(pooled(d))).toBe('the pool is ext4, not btrfs');
      spyOn(disks.io, 'isMount').mockReturnValue(false);
      expect(pf.notInPool(pooled(d))).toBe(`the pool is not mounted at ${d}/agents`);
    } finally {
      done();
    }
  });

  test('the move runs in a capped unit of its own in the pool slice, outside the host agent', () => {
    const cmd = pf.moveJob('cluster.toml', 'host-agent');
    expect(cmd.slice(0, 4)).toEqual(['systemd-run', '--unit', 'agentlab-pool-host-agent', '--collect']);
    for (const p of ['Slice=agentlab.slice', 'MemoryMax=3G', 'MemorySwapMax=0']) expect(cmd).toContain(p);
    expect(cmd.slice(-5)).toEqual([
      '--config',
      join(process.cwd(), 'cluster.toml'),
      'storage',
      'into-pool',
      'host-agent',
    ]);
  });
});

describe('A move refused', () => {
  test('says why: no room in the pool, containers on it, mounts inside, a leftover', () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const f = hostAgentOf(cfg);
      roomy(d, 0);
      expect(pf.refused(cfg, f, 13e9)).toBe('');
      expect(pf.refused(cfg, f, 50 * GIB)).toBe(
        'the pool has 57 GB free and the copy needs 59 GB: free some of the pool, or grow it ([storage] pool_size)',
      );
      spyOn(pf.io, 'holders').mockReturnValue(['abc123']);
      expect(pf.refused(cfg, f, GIB)).toBe('running containers use it (abc123): stop them first');
      spyOn(pf.io, 'mountsInside').mockReturnValue([`${d}/hostagent/workspace/x`]);
      expect(pf.refused(cfg, f, GIB)).toStartWith(`${d}/hostagent/workspace/x mounted inside it`);
      mkdirSync(pf.beforePool(f));
      expect(pf.refused(cfg, f, GIB)).toBe(
        `${d}/hostagent.before-pool is left from an earlier move: look in it and remove it first`,
      );
    } finally {
      done();
    }
  });
});

describe('Apply', () => {
  test('a folder that holds files is handed to its job; an empty one is made in the pool at once', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      roomy(d, 13e9);
      const moving = await pf.ensure(cfg, new Plan(true), 'cluster.toml');
      expect([...moving]).toEqual(['host-agent']);
      expect(OUT.changes.map((c) => c.change)).toEqual([
        `move ${d}/hostagent (13 GB) into the agents' pool once this agentctl is done: agentlab-pool-host-agent ` +
          `copies it, stops ${hostagent.UNIT} for the last changes, checks the copy and binds it in place; the ` +
          `folder stays as ${d}/hostagent.before-pool (journalctl -u agentlab-pool-host-agent)`,
        `make ${d}/backups a folder in the agents' pool (${d}/agents/.agentlab/backups)`,
      ]);
      expect(OUT.messages.join('\n')).toContain(pf.moveJob('cluster.toml', 'host-agent').join(' '));
      // already under way: nothing new, still the job's to restart
      spyOn(pf.io, 'jobActive').mockReturnValue(true);
      quiet();
      expect([...(await pf.ensure(cfg, new Plan(true), 'cluster.toml'))]).toEqual(['host-agent']);
      expect(OUT.changes.map((c) => c.change).filter((c) => c.startsWith('move'))).toEqual([]);
    } finally {
      done();
    }
  });

  test('a folder that would not fit stays, with a warning, and apply restarts as ever', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      roomy(d, 60 * GIB);
      expect([...(await pf.ensure(cfg, new Plan(true), 'cluster.toml'))]).toEqual([]);
      expect(OUT.warnings.join('\n')).toContain(
        `${d}/hostagent stays outside the agents' pool: the pool has 57 GB free`,
      );
    } finally {
      done();
    }
  });

  test('moved: bound again if it is not, and its unit told to wait for it at boot', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = pooled(d);
      const f = hostAgentOf(cfg);
      roomy(d, 0);
      mkdirSync(f.sub, { recursive: true });
      expect([...(await pf.ensure(cfg, new Plan(true), 'cluster.toml'))]).toEqual([]);
      const dropIn = `${d}/systemd/${hostagent.UNIT}.d/20-pool-folder.conf`;
      expect(OUT.changes.map((c) => c.change)).toEqual([
        `bind ${f.sub} at ${d}/hostagent`,
        `write ${dropIn} (${hostagent.UNIT} waits for ${d}/hostagent at boot)`,
        `make ${d}/backups a folder in the agents' pool (${d}/agents/.agentlab/backups)`,
      ]);
      expect(pf.dropInText(f)).toBe(
        "# agentlab: its folder lives in the agents' pool, bound at boot by agentlab-disks; written by agentctl apply.\n" +
          `[Unit]\nAfter=agentlab-disks.service\nRequiresMountsFor=${d}/hostagent\n\n` +
          `[Service]\nExecStartPre=/usr/bin/mountpoint -q ${d}/hostagent\n`,
      );
      // settled: bound, its drop-in written
      spyOn(disks.io, 'isMount').mockReturnValue(true);
      mkdirSync(pf.folders(cfg)[1]?.sub ?? '', { recursive: true });
      mkdirSync(`${d}/systemd/${hostagent.UNIT}.d`, { recursive: true });
      writeFileSync(dropIn, pf.dropInText(f));
      quiet();
      await pf.ensure(cfg, new Plan(true), 'cluster.toml');
      expect(OUT.changes).toEqual([]);
    } finally {
      done();
    }
  });

  test('nothing on a host without a pool image', async () => {
    const [d, done] = tempDir();
    try {
      holding(d);
      roomy(d, 0);
      expect([...(await pf.ensure(pooled(d, { storage__pool_size: '' }), new Plan(true), 'x'))]).toEqual([]);
      expect(OUT.changes).toEqual([]);
    } finally {
      done();
    }
  });
});

describe('The move', () => {
  // Every command faked but mv and rmdir, which run for real in the throwaway folder; `fail` starts the command that
  // fails, `changed` is what the check's rsync still finds.
  function fakeHost(d: string, bytes: number, fail = '', changed = ''): string[][] {
    roomy(d, bytes);
    spyOn(util, 'isRoot').mockReturnValue(true);
    const ran: string[][] = [];
    spyOn(util, 'run').mockImplementation((cmd, opts) => {
      ran.push(cmd);
      if (fail && cmd.join(' ').startsWith(fail)) {
        if (opts?.check !== false) throw new util.Failed(`${cmd.join(' ')} failed (1): no`);
        return [1, 'no'];
      }
      if (cmd[0] === 'mv' || cmd[0] === 'rmdir') return [Bun.spawnSync(cmd).exitCode, ''];
      if (cmd[0] === 'btrfs') mkdirSync(cmd.at(-1) ?? '', { recursive: true });
      if (changed && cmd.includes('--itemize-changes')) return [0, changed];
      return [0, ''];
    });
    return ran;
  }

  test('copies live, stops the host agent, checks the copy, sets the folder aside, binds the copy, starts it', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const ran = fakeHost(d, 13e9);
      await pf.job(cfg, 'host-agent');
      const dir = `${d}/hostagent`;
      const sub = `${d}/agents/.agentlab/host-agent`;
      const copy = [...pf.COPY, `${dir}/`, `${sub}.new/`];
      expect(ran).toEqual([
        ['btrfs', 'subvolume', 'create', `${sub}.new`],
        copy,
        ['systemctl', 'stop', hostagent.UNIT],
        copy,
        [...pf.COPY, '--dry-run', '--itemize-changes', `${dir}/`, `${sub}.new/`],
        ['find', dir, '-xdev', '-printf', '%y %s\\n'],
        ['find', `${sub}.new`, '-xdev', '-printf', '%y %s\\n'],
        ['cmp', '-s', `${dir}/home/.claude/.credentials.json`, `${sub}.new/home/.claude/.credentials.json`],
        ['cmp', '-s', `${dir}/home/.ssh/id_ed25519`, `${sub}.new/home/.ssh/id_ed25519`],
        ['mv', '-T', dir, `${dir}.before-pool`],
        ['mv', '-T', `${sub}.new`, sub],
        ['mount', '--bind', sub, dir],
        ['systemctl', 'daemon-reload'],
        ['systemctl', 'start', hostagent.UNIT],
      ]);
      expect(readFileSync(`${dir}.before-pool/home/.ssh/id_ed25519`, 'utf8')).toBe('key'); // kept, not deleted
      expect(readFileSync(pf.dropInPath(hostagent.UNIT), 'utf8')).toContain(`RequiresMountsFor=${dir}`);
      expect(readFileSync(`${d}/hub/watch/events.jsonl`, 'utf8')).toContain("moved into the agents' pool");
    } finally {
      done();
    }
  });

  test('a failed bind puts the folder back and starts the host agent all the same', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const dir = `${d}/hostagent`;
      const sub = `${d}/agents/.agentlab/host-agent`;
      const ran = fakeHost(d, GIB, 'mount --bind');
      const failed = await pf.job(cfg, 'host-agent').then(
        () => '',
        (e: unknown) => (e instanceof util.Failed ? e.message : 'not Failed'),
      );
      expect(failed).toStartWith('mount --bind');
      expect(ran.slice(-4)).toEqual([
        ['rmdir', dir],
        ['mv', '-T', sub, `${sub}.new`],
        ['mv', '-T', `${dir}.before-pool`, dir],
        ['systemctl', 'start', hostagent.UNIT],
      ]);
      expect(readFileSync(`${dir}/home/.ssh/id_ed25519`, 'utf8')).toBe('key');
      expect(util.exists(`${dir}.before-pool`)).toBe(false);
      expect(util.isDir(`${sub}.new`)).toBe(true); // the copy stays for the next try
      expect(readFileSync(`${d}/hub/watch/events.jsonl`, 'utf8')).toContain('"ok":false');
    } finally {
      done();
    }
  });

  test('a copy that does not match is never swapped in', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const ran = fakeHost(d, GIB, '', '>f+++++++++ home/new-file');
      const failed = await pf.job(cfg, 'host-agent').then(
        () => '',
        (e: unknown) => (e instanceof util.Failed ? e.message : 'not Failed'),
      );
      expect(failed).toBe('the copy does not match the folder: rsync still finds changes: >f+++++++++ home/new-file');
      expect(ran.some((c) => c[0] === 'mv')).toBe(false);
      expect(ran.at(-1)).toEqual(['systemctl', 'start', hostagent.UNIT]);
    } finally {
      done();
    }
  });

  test('backups move with nothing to stop or start', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = pooled(d);
      mkdirSync(`${d}/backups/2026-12-01`, { recursive: true });
      const ran = fakeHost(d, GIB);
      await pf.job(cfg, 'backups');
      expect(ran.some((c) => c[0] === 'systemctl')).toBe(false);
      expect(ran.at(-1)).toEqual(['mount', '--bind', `${d}/agents/.agentlab/backups`, `${d}/backups`]);
    } finally {
      done();
    }
  });

  test('one that would not fit stops nothing', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const ran = fakeHost(d, 60 * GIB);
      const failed = await pf.job(cfg, 'host-agent').then(
        () => '',
        (e: unknown) => (e instanceof util.Failed ? e.message : 'not Failed'),
      );
      expect(failed).toStartWith(`${d}/hostagent stays outside the agents' pool: the pool has 57 GB free`);
      expect(ran).toEqual([]);
    } finally {
      done();
    }
  });

  test.skipIf(!Bun.which('rsync'))('the check finds a key file changed in place and a file too many', () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const f = hostAgentOf(cfg);
      const to = `${d}/copy`;
      util.run(['cp', '-a', `${f.path}/.`, `${to}/`]);
      expect(pf.copyDiffers(f, f.path, to)).toBe('');
      const key = `${to}/home/.ssh/id_ed25519`;
      const was = statSync(key);
      writeFileSync(key, 'kez'); // same size, same time: only the bytes tell
      utimesSync(key, was.atime, was.mtime);
      expect(pf.copyDiffers(f, f.path, to)).toBe('home/.ssh/id_ed25519 differ');
      writeFileSync(`${to}/home/extra`, '');
      expect(pf.copyDiffers(f, f.path, to)).toStartWith('rsync still finds changes: *deleting');
    } finally {
      done();
    }
  });
});

describe('Doctor', () => {
  test('each folder in the pool and bound, its size against its share, and what a move left', () => {
    const [d, done] = tempDir();
    try {
      const cfg = pooled(d);
      roomy(d, 13e9);
      spyOn(util, 'isRoot').mockReturnValue(true);
      const by = (): Map<string, { ok: boolean; severity: string; message: string; fix: string }> => {
        const c = new Checks();
        pf.checks(cfg, c);
        return new Map(c.items.map((x) => [x.id, x]));
      };
      expect(by().get('pool-host-agent')).toMatchObject({
        severity: 'warning',
        message: `${d}/hostagent (13 GB) is not in the agents' pool yet, so the pool's cap does not hold it`,
      });
      const [ha, backups] = pf.folders(cfg) as [pf.PoolFolder, pf.PoolFolder];
      mkdirSync(ha.sub, { recursive: true });
      mkdirSync(backups.sub, { recursive: true });
      expect(by().get('pool-host-agent')?.severity).toBe('error'); // not bound: it does not start
      spyOn(disks.io, 'isMount').mockReturnValue(true);
      expect(by().get('pool-host-agent')).toMatchObject({
        ok: false,
        severity: 'warning',
        message: `${d}/hostagent: 13 GB in the agents' pool, past its 13 GB share of the budget`,
      });
      spyOn(pf.io, 'bytes').mockReturnValue(GIB);
      expect(by().get('pool-backups')).toMatchObject({ ok: true });
      expect(by().has('pool-host-agent-before')).toBe(false);
      mkdirSync(pf.beforePool(ha));
      expect(by().get('pool-host-agent-before')).toMatchObject({
        severity: 'warning',
        message: `${d}/hostagent.before-pool (1.1 GB) is ${d}/hostagent from before the pool, kept for you`,
        fix: `once it works from the pool, and with the owner's OK: sudo rm -rf ${d}/hostagent.before-pool`,
      });
      spyOn(pf.io, 'poolFs').mockReturnValue('ext4');
      expect([...by().keys()]).toEqual(['pool-folders']);
    } finally {
      done();
    }
  });
});
