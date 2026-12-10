// Ported from cli/tests/test_cli.py: DiskSizes (sizes, shrinking, the ext4 -> btrfs conversion and its job, status and
// doctor lines of the disks).
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import type { AgentCfg, Cluster } from '#agentctl/src/core/config.ts';
import * as convert from '#agentctl/src/features/storage/utils/convert.ts';
import { Checks, deploy } from '#agentctl/src/features/stacks/index.ts';
import * as disks from '#agentctl/src/features/storage/utils/disks.ts';
import * as lock from '#agentctl/src/core/lock.ts';
import { IllegalStateError } from '#agentctl/src/core/utils/machine.ts';
import { template } from '#agentctl/src/features/companions/index.ts';
import { update } from '#agentctl/src/features/updates/index.ts';
import * as util from '#agentctl/src/core/util.ts';
import { Failed, OUT, Plan } from '#agentctl/src/core/util.ts';
import { doctorWith } from '#tests/agentctl/support/doctor.ts';
import { statusWith } from '#tests/agentctl/support/status.ts';
import { hostEvents, problems, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

const GIB = 2 ** 30;
const MIB = 2 ** 20;

let tmps: (() => void)[] = [];

function temp(): string {
  const [d, done] = tempDir();
  tmps.push(done);
  return d;
}

beforeEach(() => {
  quiet();
});

afterEach(() => {
  mock.restore();
  for (const done of tmps) done();
  tmps = [];
  quiet();
});

function perPerson(storage: Record<string, unknown> = {}, data?: string): Cluster {
  const sections: Record<string, unknown> = { storage__mode: 'per-person' };
  for (const [k, v] of Object.entries(storage)) sections[`storage__${k}`] = v;
  const cfg = resolve(undefined, sections);
  if (data !== undefined) cfg.data = data;
  return cfg;
}

function sizes(cfg: Cluster, hostGib: number): Record<string, string> {
  const host = spyOn(disks.io, 'hostBytes').mockReturnValue(hostGib * GIB);
  try {
    return Object.fromEntries(disks.units(cfg).map((u) => [u.name, u.size]));
  } finally {
    host.mockRestore();
  }
}

// A plan that only records what it would do.
function recorder(): [Plan, string[]] {
  const plan = new Plan(true);
  const did: string[] = [];
  spyOn(plan, 'do').mockImplementation((what) => {
    did.push(what);
    return Promise.resolve(undefined);
  });
  return [plan, did];
}

function saveProgress(cfg: Cluster, disk: string, p: Record<string, unknown>): void {
  mkdirSync(`${cfg.data}/state`, { recursive: true });
  writeFileSync(`${cfg.data}/state/convert-${disk}.json`, JSON.stringify(p));
}

function blank(path: string, size: number): void {
  writeFileSync(path, '');
  truncateSync(path, size);
}

describe('DiskSizes: sizes', () => {
  test('auto splits the host after its reserve', () => {
    let cfg = perPerson({ person_size: 'auto', host_reserve: '100G' });
    expect(sizes(cfg, 500)).toEqual({ 'sara-example-com': '200g', 'omar-example-com': '200g' });
    cfg = perPerson({ person_size: 'auto' }); // 15 % by default
    expect(sizes(cfg, 1000)['sara-example-com']).toBe('425g');
  });

  test('auto leaves fixed sizes alone', () => {
    const cfg = perPerson({ person_size: 'auto', host_reserve: '100G', person_sizes: { 'omar@example.com': '100G' } });
    expect(sizes(cfg, 500)).toEqual({ 'sara-example-com': '300g', 'omar-example-com': '100g' });
  });

  test('auto with nothing left fails', () => {
    const cfg = perPerson({ person_size: 'auto', host_reserve: '600G' });
    expect(() => sizes(cfg, 500)).toThrow(Failed);
  });

  test('a bad reserve is a config problem', () => {
    expect(problems(undefined, { storage__host_reserve: '120%' })).toContain('host_reserve');
    expect(problems(undefined, { storage__host_reserve: 'lots' })).toContain('host_reserve');
  });

  test('new disks are btrfs, and the filesystem is checked', () => {
    const calls: string[] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd[0] ?? '');
      return [1, ''];
    });
    disks.create(`${temp()}/new.img`, MIB, 'sara', 'btrfs');
    expect(calls).toEqual(['mkfs.btrfs']); // a new image: nothing to check before formatting
    expect(resolve().storage.filesystem).toBe('btrfs');
    expect(problems(undefined, { storage__filesystem: 'zfs' })).toContain('[storage] filesystem');
  });
});

describe('DiskSizes: planning a shrink', () => {
  interface Shrink {
    busy?: boolean;
    freeGib?: number;
    mounted?: boolean;
    fs?: string;
  }

  async function planShrink(
    usedGib: number,
    haveGib: number,
    wantGib: number,
    { busy = false, freeGib = 500, mounted = true, fs = 'ext4' }: Shrink = {},
  ): Promise<[string[], string[]]> {
    const cfg = perPerson();
    const u = disks.units(cfg)[0];
    if (!u) throw new Error('no disk');
    const [plan, did] = recorder();
    spyOn(disks.io, 'isMount').mockReturnValue(mounted);
    spyOn(disks.io, 'usage').mockReturnValue({ size: 0, used: usedGib * GIB, avail: freeGib * GIB });
    spyOn(deploy, 'agentBusy').mockReturnValue(busy);
    spyOn(disks, 'fsType').mockReturnValue(fs);
    OUT.warnings = [];
    await disks.shrink(cfg, u, haveGib * GIB, wantGib * GIB, plan);
    mock.restore();
    return [did, [...OUT.warnings]];
  }

  test('it goes to the asked size when the data fits', async () => {
    const [done] = await planShrink(50, 110, 88);
    expect(done.length).toBe(1);
    expect(done[0]).toContain('110 -> 88 GiB (stops agentlab-agent-sara');
  });

  test('it stops short of the data', async () => {
    const [done, warned] = await planShrink(90, 110, 88);
    expect(done[0]).toContain('110 -> 99 GiB');
    expect(warned.length).toBeGreaterThan(0);
  });

  test('it waits when it is not safe yet', async () => {
    expect((await planShrink(100, 110, 88))[0]).toEqual([]); // the data needs the room
    expect((await planShrink(10, 110, 109.5))[0]).toEqual([]); // too small a step to stop anyone for
    expect((await planShrink(10, 110, 88, { busy: true }))[0]).toEqual([]); // mid-turn
    expect((await planShrink(30, 110, 88, { freeGib: 40 }))[0]).toEqual([]); // no host room for the moved blocks
    expect((await planShrink(10, 110, 88, { mounted: false }))[0]).toEqual([]); // data unmeasured
  });

  test('a btrfs disk shrinks live with nobody stopped', async () => {
    // mid-turn, little host room: fine
    const [done] = await planShrink(50, 110, 88, { fs: 'btrfs', busy: true, freeGib: 1 });
    expect(done).toEqual(['shrink the sara-example-com disk 110 -> 88 GiB (live)']);
    expect((await planShrink(90, 110, 88, { fs: 'btrfs' }))[0]).toEqual([
      'shrink the sara-example-com disk 110 -> 99 GiB (live)',
    ]);
  });
});

describe('DiskSizes: an offline shrink', () => {
  interface Run {
    rcs?: Record<string, number>; // command (or 'e2fsck -n') -> exit code
    fail?: string; // the command that throws
    holder?: boolean; // another running container (the hub) mounts the disk
    startFails?: boolean;
  }

  async function runShrink({ rcs = {}, fail, holder = false, startFails = false }: Run = {}): Promise<{
    calls: string[];
    size: number;
    mounted: boolean;
    left: boolean;
    warned: string[];
  }> {
    const tmp = temp();
    const img = `${tmp}/sara.img`;
    blank(img, 8 * MIB);
    const u: disks.Unit = {
      name: 'sara',
      image: img,
      mount: `${tmp}/mnt`,
      size: '4m',
      stacks: ['agentlab-agent-sara'],
    };
    let mounted = true;
    const calls: string[] = [];
    const states = ['running', 'running', 'exited'];
    spyOn(util, 'run').mockImplementation((cmd) => {
      const docker = cmd[0] === 'docker';
      const name =
        cmd[0] === 'e2fsck' && cmd[1] === '-f' && cmd[2] === '-n'
          ? 'e2fsck -n'
          : docker
            ? cmd.slice(0, 2).join(' ')
            : (cmd[0] ?? '');
      calls.push(name);
      if (name === 'docker ps') return [0, holder ? 'c0ffee\nbeef00' : ''];
      if (name === 'docker inspect') return [0, `c0ffee ${tmp}/data|${tmp}/mnt|\nbeef00 ${tmp}/mnt-other|`];
      if (name === 'resize2fs') writeFileSync(disks.undoFile(img), '');
      if (name === 'losetup') return [0, '/dev/loop9'];
      if (name === fail) throw new Failed(`${name} failed`);
      if ((name === 'umount' || name === 'mount') && !rcs[name]) mounted = name === 'mount';
      return [rcs[name] ?? 0, ''];
    });
    spyOn(disks.io, 'isMount').mockImplementation(() => mounted);
    spyOn(disks, 'fsBytes').mockReturnValue(4 * MIB);
    spyOn(disks, 'fsType').mockReturnValue('ext4');
    spyOn(disks, 'device').mockReturnValue('7:0');
    spyOn(disks, 'mountedElsewhere').mockReturnValue([]);
    spyOn(disks, 'loopDevice').mockReturnValue(null);
    spyOn(deploy, 'stackContainers').mockImplementation(() => [
      { state: states.shift() ?? 'exited' } as deploy.ContainerRow,
    ]);
    spyOn(deploy, 'stop').mockImplementation(() => {
      calls.push('stop');
      return Promise.resolve();
    });
    spyOn(deploy, 'start').mockImplementation(() => {
      calls.push('start');
      return startFails ? Promise.reject(new Failed('coolify said no')) : Promise.resolve();
    });
    OUT.warnings = [];
    await disks.shrinkOffline(perPerson(), u, 4 * MIB, () => Promise.resolve());
    const left = existsSync(disks.undoFile(img));
    const size = statSync(img).size;
    const warned = [...OUT.warnings];
    mock.restore();
    return { calls, size, mounted, left, warned };
  }

  test('it runs offline checks and cuts the image last', async () => {
    const { calls, size, mounted, left, warned } = await runShrink();
    expect(calls).toEqual([
      'stop',
      'docker ps',
      'umount',
      'e2fsck',
      'losetup',
      'resize2fs',
      'losetup',
      'e2fsck -n',
      'mount',
      'start',
    ]);
    expect([size, mounted, left, warned]).toEqual([4 * MIB, true, false, []]);
  });

  test('other containers holding the disk stop for the shrink and come back', async () => {
    const { calls, size, warned } = await runShrink({ holder: true });
    expect(calls.slice(1, 5)).toEqual(['docker ps', 'docker inspect', 'docker stop', 'umount']);
    expect([calls.slice(-2), size, warned]).toEqual([['docker start', 'start'], 4 * MIB, []]); // the hub first
  });

  test('a failed remount still brings back the hub, but not the agent', async () => {
    const { calls, mounted, warned } = await runShrink({ holder: true, rcs: { mount: 32 }, fail: 'resize2fs' });
    expect(calls).toContain('docker start');
    expect(calls).not.toContain('start'); // never on the bare folder under the mount point
    expect(mounted).toBe(false);
    expect(warned.some((w) => w.includes('stay stopped'))).toBe(true);
  });

  test('a stack that fails to start does not keep the hub down', async () => {
    const { calls, warned } = await runShrink({ holder: true, startFails: true });
    expect(calls).toContain('docker start');
    expect(warned.some((w) => w.includes('could not be started again'))).toBe(true);
  });

  test('a holder that is this agentctl says so', () => {
    expect(disks.processOf(process.pid)).toBe(`${process.pid} (this agentctl)`);
  });

  test('a busy disk says what holds it', async () => {
    const { size, mounted, warned } = await runShrink({ rcs: { umount: 32 } });
    expect(warned[0]).toContain('mounts inside it:');
    expect(warned[0]).toContain('processes using it:');
    expect([size, mounted]).toEqual([8 * MIB, true]);
  });

  test('a refused shrink keeps the image and brings everything back', async () => {
    const { calls, size, mounted, left, warned } = await runShrink({ fail: 'resize2fs' });
    expect(calls.slice(-5)).toEqual(['resize2fs', 'losetup', 'e2fsck -n', 'mount', 'start']);
    expect([size, mounted, left]).toEqual([8 * MIB, true, false]);
    expect(warned[0]).toContain('not shrunk');
  });

  test('a damaged shrink is undone', async () => {
    const { calls, size, mounted, left } = await runShrink({ rcs: { 'e2fsck -n': 4 } });
    expect(calls).toContain('e2undo');
    expect([size, mounted, left, calls.at(-1)]).toEqual([8 * MIB, true, false, 'start']);
  });

  test('a failed undo leaves the disk alone', async () => {
    const { calls, size, mounted, left, warned } = await runShrink({ rcs: { 'e2fsck -n': 4 }, fail: 'e2undo' });
    expect([size, mounted, left]).toEqual([8 * MIB, false, true]);
    expect(calls).not.toContain('start');
    expect(warned.at(-1)).toContain('e2undo');
  });

  test('an interrupted shrink is checked before mounting', async () => {
    const tmp = temp();
    const img = `${tmp}/sara.img`;
    for (const path of [img, disks.undoFile(img)]) writeFileSync(path, '');
    const u: disks.Unit = { name: 'sara', image: img, mount: `${tmp}/mnt`, size: '1g', stacks: [] };
    const [plan, did] = recorder();
    spyOn(disks.io, 'isMount').mockReturnValue(false);
    spyOn(disks, 'fsType').mockReturnValue('');
    await disks.ensureUnit(perPerson(), u, plan);
    expect(did).toEqual(['roll back the interrupted shrink of the sara disk', `mount the sara disk at ${tmp}/mnt`]);
  });

  test('the shared pool never shrinks to a smaller budget', async () => {
    const tmp = temp();
    const img = `${tmp}/pool.img`;
    blank(img, 8 * MIB);
    const u: disks.Unit = { name: 'pool', image: img, mount: `${tmp}/mnt`, size: '4m', stacks: [] };
    const [plan, did] = recorder();
    spyOn(disks.io, 'isMount').mockReturnValue(true);
    spyOn(disks, 'fsType').mockReturnValue('btrfs');
    spyOn(disks, 'loopDevice').mockReturnValue(null);
    await disks.ensureUnit(perPerson(), u, plan);
    expect(did).toEqual([]);
    expect(statSync(img).size).toBe(8 * MIB);
  });

  function live(resizeRc = 0): [string[], number] {
    const tmp = temp();
    const img = `${tmp}/sara.img`;
    blank(img, 8 * MIB);
    const calls: string[] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd.slice(0, 3).join(' '));
      return [cmd[0] === 'btrfs' ? resizeRc : 0, resizeRc ? 'no space left' : ''];
    });
    spyOn(disks, 'loopDevice').mockReturnValue('/dev/loop9');
    spyOn(disks.io, 'isMount').mockReturnValue(true);
    const u: disks.Unit = {
      name: 'sara',
      image: img,
      mount: `${tmp}/mnt`,
      size: '4m',
      stacks: ['agentlab-agent-sara'],
    };
    try {
      disks.shrinkLive(u, 4 * MIB);
    } finally {
      mock.restore();
    }
    return [calls, statSync(img).size];
  }

  test('a live shrink cuts the image only after btrfs moved the data', () => {
    expect(live()).toEqual([['btrfs filesystem resize', 'losetup -c /dev/loop9'], 4 * MIB]);
    expect(() => live(1)).toThrow(/not shrunk .*no space left/);
  });
});

describe('DiskSizes: starting a conversion', () => {
  async function ensure(fs: string, filesystem = 'btrfs', converting = false): Promise<string[]> {
    const tmp = temp();
    const img = `${tmp}/sara.img`;
    blank(img, GIB);
    const u: disks.Unit = {
      name: 'sara',
      image: img,
      mount: `${tmp}/mnt`,
      size: '1g',
      stacks: ['agentlab-agent-sara'],
    };
    const [plan, did] = recorder();
    const cfg = perPerson({ filesystem }, tmp);
    spyOn(disks.io, 'isMount').mockReturnValue(false);
    spyOn(disks, 'fsType').mockReturnValue(fs);
    spyOn(util, 'run').mockReturnValue([0, converting ? 'active' : 'inactive']);
    if (await disks.ensureUnit(cfg, u, plan)) await convert.start(cfg, u, plan); // as apply does
    mock.restore();
    return did;
  }

  test('an ext4 disk starts its background conversion once, and only when asked', async () => {
    const [mount, background] = await ensure('ext4');
    expect(mount).toStartWith('mount the sara disk at '); // the agents run on ext4 meanwhile
    expect(background).toBe('convert the sara disk to btrfs in the background (no stop until its agents are idle)');
    expect((await ensure('ext4', 'btrfs', true)).length).toBe(1); // its job runs already: only the mount
    const btrfs = await ensure('btrfs'); // already btrfs: only mounted
    expect(btrfs.length).toBe(1);
    expect(btrfs[0]).toStartWith('mount the sara disk at ');
    expect((await ensure('ext4', 'ext4')).join(' ')).not.toContain('convert'); // ext4 asked for: left as it is
  });

  test('the job starts at idle priority, and a job a reboot killed resumes', async () => {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    const calls: string[][] = [];
    saveProgress(cfg, 'sara', { state: 'waiting', at: 0, why: '', data: 0, started: 0 });
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd);
      return [3, 'inactive'];
    });
    const u: disks.Unit = { name: 'sara', image: '', mount: '', size: '', stacks: [] };
    await convert.start(cfg, u, new Plan(false), '/etc/agentlab/cluster.toml', () => Promise.resolve());
    expect(convert.progress(cfg, 'sara')?.state).toBe('paused'); // the job takes it from there
    const launch = calls.find((c) => c[0] === 'systemd-run') ?? [];
    expect(launch.slice(0, 3)).toEqual(['systemd-run', '--unit', 'agentlab-convert-sara']);
    expect(launch).toContain('IOSchedulingClass=idle');
    expect(launch).toContain('MemoryHigh=2G'); // its cache capped: no writeback bursts that stall the agents
    expect(launch).toContain('MemoryMax=3G');
    expect(launch).toContain('Slice=agentlab.slice');
    expect(launch.slice(-5)).toEqual(['--config', '/etc/agentlab/cluster.toml', 'storage', 'convert', 'sara']);
  });

  interface Launched {
    got: convert.Launch;
    p: convert.Progress | null;
    seen: { atLaunch?: string | undefined; ran?: boolean; feed?: [string, string, boolean][] };
    said: string;
  }

  // apply's launch against a real state file: `job(cfg)` is what the job does by the first look (none: nothing yet),
  // `active` each answer of systemctl is-active (then the last again).
  async function launch(
    job?: (cfg: Cluster) => Promise<void> | void,
    active: string[] = ['active'],
    systemdRun: [number, string] = [0, ''],
    journal = '',
  ): Promise<Launched> {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    const seen: Launched['seen'] = {};
    const answers = [...active];
    spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd[0] === 'systemd-run') {
        seen.atLaunch = convert.progress(cfg, 'sara')?.state; // the hub shows it from before the job
        return systemdRun;
      }
      if (cmd[0] === 'systemctl' && cmd[1] === 'is-active')
        return [0, answers.length > 1 ? (answers.shift() ?? '') : (answers[0] ?? '')];
      return cmd[0] === 'journalctl' ? [0, journal] : [0, ''];
    });
    const sleep = async (): Promise<void> => {
      if (job && !seen.ran) {
        seen.ran = true;
        await job(cfg);
      }
    };
    const stopHost = hostEvents(tmp);
    let got: Awaited<ReturnType<typeof convert.launch>>;
    try {
      got = await convert.launch(cfg, 'sara', '/etc/agentlab/cluster.toml', sleep);
    } finally {
      await stopHost();
    }
    try {
      seen.feed = readFileSync(`${tmp}/hub/watch/events.jsonl`, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { title: string; detail: string; ok: boolean })
        .map((e) => [e.title, e.detail, e.ok]);
    } catch {
      // no events
    }
    const said = OUT.messages.join('\n');
    mock.restore();
    quiet();
    return { got, p: convert.progress(cfg, 'sara'), seen, said };
  }

  test('apply says whether each conversion came up', async () => {
    const copying = (cfg: Cluster): Promise<void> | void => {
      const p = convert.progress(cfg, 'sara');
      if (p) return convert.move(cfg, 'sara', p, 'copying');
    };
    const first = await launch(copying);
    expect([first.got.started, first.p?.state, first.seen.atLaunch]).toEqual([true, 'copying', 'starting']);
    expect(first.said).toContain(
      "sara disk: conversion started: watch it on the hub's Storage page or `agentctl status`",
    );
    const later = await launch(); // still getting ready after the wait, and its unit runs: started
    expect([later.got.started, later.p?.state]).toEqual([true, 'starting']);
  });

  test('a job that never comes up is an error, with its reason in red on the hub', async () => {
    const why = 'Traceback (most recent call last):\nModuleNotFoundError: No module named agentlab';
    const { got, p, seen } = await launch(undefined, ['active', 'failed'], [0, ''], why);
    expect(got.started).toBe(false);
    expect(got.why).toContain('ModuleNotFoundError: No module named agentlab');
    expect([p?.state, p?.why]).toEqual(['paused', `the job did not start: ${got.why}`]);
    expect(seen.feed?.length).toBe(1);
    const [title, detail, ok] = seen.feed?.[0] ?? [];
    expect([title, ok]).toEqual(['sara disk: btrfs conversion paused', false]);
    expect(detail).toContain('ModuleNotFoundError');
    const refused = await launch(undefined, ['active'], [1, 'Failed to start transient service unit: Unit exists']);
    expect(refused.got.why).toContain('Failed to start transient service unit'); // systemd-run's own refusal
    expect(refused.p?.state).toBe('paused');
  });

  test('a job that pauses itself at once says why', async () => {
    const noRoom = (cfg: Cluster): Promise<void> | void => {
      const p = convert.progress(cfg, 'sara');
      if (p)
        return convert.move(cfg, 'sara', p, 'paused', 'the host needs room for a copy of 10 GiB and still its reserve');
    };
    const { got, p } = await launch(noRoom, ['inactive']);
    expect([got.started, got.why]).toEqual([false, p?.why ?? '']);
    expect(got.why).toContain('needs room for a copy');
  });

  test.skipIf(process.getuid?.() !== 0)("the unit's command comes up as systemd runs it", async () => {
    // the exact command apply hands systemd-run, run the way a unit runs it: no terminal, from /, a bare PATH
    const tmp = temp();
    const path = `${tmp}/cluster.toml`;
    writeFileSync(
      path,
      `[cluster]\nname = "test"\ndomain = "agents.example.com"\nhub_domain = "agents-hub.example.com"\n` +
        `data = "${tmp}"\ndeploy = "compose"\n\n[auth]\nmode = "cloudflare-access"\nadmins = ["boss@example.com"]\n\n` +
        `[auth.cloudflare]\nteam = "example"\n\n[[agents]]\nid = "sara"\nowner = "sara@example.com"\n\n` +
        `[storage]\nmode = "per-person"\nperson_size = "1g"\n`,
    );
    const cfg = perPerson({ person_size: '1g' }, tmp);
    const start = { state: 'starting', at: 0, why: '', data: 0, started: 0 };
    saveProgress(cfg, 'sara-example-com', start);
    const launched: string[][] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      launched.push(cmd);
      return [0, 'inactive'];
    });
    await convert.launch(cfg, 'sara-example-com', path, () => Promise.resolve());
    mock.restore();
    const unit = launched.find((c) => c[0] === 'systemd-run') ?? [];
    const command = unit.slice(unit.indexOf(process.execPath)); // what follows the unit's properties
    expect(command[0]).toBe(process.execPath);
    const env = unit.find((c) => c.startsWith('--setenv=AGENTLAB_CHECKOUT='))?.split('=')[2] ?? '';
    saveProgress(cfg, 'sara-example-com', start);
    const done = Bun.spawnSync(command, {
      cwd: '/',
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', AGENTLAB_CHECKOUT: env },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 60_000,
    });
    expect(done.stderr.toString()).not.toContain('error:');
    expect(done.exitCode).toBe(0);
    // no images or mounts here: it waits for btrfs-progs, or pauses for want of the disk, but never sits silent
    expect(['blocked', 'paused']).toContain(convert.progress(cfg, 'sara-example-com')?.state ?? '');
  });
});

describe('DiskSizes: lines of a conversion', () => {
  test('a copy keeps how far it got for the hub and status', async () => {
    const got = await job({
      progress: [
        '  1,073,741,824  10%   50.00MB/s    0:03:00',
        '  3,221,225,472  30%   51.00MB/s    0:02:00 (xfr#4, ir-chk=1000/5000)',
        '  5,368,709,120  50%   51.20MB/s    0:01:40 (xfr#9, to-chk=1/20)',
      ],
    });
    const live = got.saves.filter((s) => s.state === 'copying' && s.copied);
    expect(live.length).toBe(1); // every PROGRESS_S (10 s), never at every watch
    const [first] = live;
    expect({
      copied: first?.copied,
      rate: first?.rate,
      eta: first?.eta,
      passes: first?.passes,
      fresh: first?.fresh,
    }).toEqual({ copied: 5 * GIB, rate: GIB / 2, eta: 10, passes: 1, fresh: true });
    expect(first && convert.line(first, true)).toBe('ext4 → btrfs · Copying 50% · 5 of 10 GB · ~1 min left');
    expect(got.state).toBe('done');
  });

  test('a catch-up pass counts, and the wait names who it waits for', async () => {
    const got = await job({ busy: Array.from({ length: 61 }, () => true) }); // busy past CATCH_UP_S: a catch-up pass
    const wait = got.saves.find((s) => s.state === 'waiting' && s.busy);
    expect(wait?.busy).toEqual(['sara']);
    expect(wait && convert.line(wait, true)).toBe(
      'ext4 → btrfs · Copied · switches when its agents are idle (sara mid-turn)',
    );
    const catchUp = got.saves.filter((s) => s.state === 'copying' && s.passes === 2);
    expect(catchUp.length).toBeGreaterThan(0);
    expect(catchUp[0]?.fresh).toBe(false); // only what changed: no percentage to tell
    expect(catchUp[0] && convert.line(catchUp[0], true)).toBe('ext4 → btrfs · Catching up (pass 2) · 0.0 GB so far');
  });

  test('each state has its line, and a done one none', () => {
    const p = { at: 0, why: '', data: 0, started: 0 };
    const cases: [convert.State, string][] = [
      ['starting', ''],
      ['switching', ''],
      ['paused', 'the copy ran too long'],
      ['blocked', 'btrfs-progs'],
      ['done', ''],
    ];
    const lines = Object.fromEntries(cases.map(([state, why]) => [state, convert.line({ ...p, state, why }, true)]));
    expect(lines).toEqual({
      starting: 'ext4 → btrfs · Starting',
      switching: 'ext4 → btrfs · Switching (back in seconds)',
      paused: 'ext4 → btrfs · Paused: the copy ran too long · sudo agentctl apply retries',
      blocked: 'ext4 → btrfs · Waiting for btrfs-progs · sudo agentctl update installs it',
      done: '',
    });
    expect(convert.line({ ...p, state: 'copying' }, false)).toBe(
      'ext4 → btrfs · Stopped (interrupted): the next agentctl apply resumes it',
    );
  });

  test("status says each disk's filesystem as mounted, and when it became btrfs", async () => {
    const tmp = temp();
    writeFileSync(
      `${tmp}/mounts`,
      '/dev/loop1 /p/omar ext4 rw 0 0\n/dev/loop2 /p/omar btrfs rw,compress=zstd:1 0 0\n/dev/loop3 /p/sara ext4 rw 0 0\n',
    );
    expect(['/p/omar', '/p/sara', '/p/x'].map((p) => disks.mountFs(p, `${tmp}/mounts`))).toEqual(['btrfs', 'ext4', '']);
    const cfg = perPerson({}, tmp);
    const at = new Date(2026, 11, 1, 12).getTime() / 1000;
    saveProgress(cfg, 'omar-example-com', { state: 'done', at, why: '', data: 0, started: 0 });
    const omar = { owner: 'omar@example.com', storage_unit: '/p/omar' } as AgentCfg;
    const fs = spyOn(disks, 'mountFs').mockReturnValue('btrfs');
    const { collect } = statusWith();
    const fsOf = (a: AgentCfg): Promise<string> => Effect.runPromise(collect.fsOf(cfg, a));
    expect(await fsOf(omar)).toBe('btrfs (converted 2026-12-01)');
    expect(await fsOf({ ...omar, owner: 'sara@example.com' })).toBe('btrfs'); // made btrfs
    fs.mockReturnValue('ext4');
    expect(await fsOf(omar)).toBe('ext4');
  });

  test("status and doctor print each disk's conversion", async () => {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    const p = { state: 'copying', at: 0, why: '', data: 27 * GIB, started: 0, copied: 11 * GIB, eta: 360 };
    saveProgress(cfg, 'sara-example-com', { ...p, fresh: true, passes: 1 });
    saveProgress(cfg, 'omar-example-com', { ...p, state: 'paused', why: 'the copy ran too long' });
    spyOn(disks.io, 'hostBytes').mockReturnValue(1000 * GIB);
    spyOn(util, 'run').mockReturnValue([0, 'active']);
    expect(convert.lines(cfg)).toEqual(
      new Map<string, [boolean, string]>([
        ['sara-example-com', [true, 'ext4 → btrfs · Copying 40% · 11 of 27 GB · ~6 min left']],
        ['omar-example-com', [false, 'ext4 → btrfs · Paused: the copy ran too long · sudo agentctl apply retries']],
      ]),
    );
    const checks = new Checks();
    spyOn(util, 'isMount').mockReturnValue(true);
    await Effect.runPromise(doctorWith({ util: { isMount: () => Effect.succeed(true) } }).storage.storage(cfg, checks));
    spyOn(update, 'last').mockReturnValue({});
    spyOn(template, 'summary').mockReturnValue([]);
    const { command } = statusWith({
      util: { isRoot: Effect.succeed(true) },
      collect: { collect: () => Effect.succeed({ core: {}, agents: [], companions: [] }) },
      queues: { hostJobs: () => Effect.succeed([]) },
    });
    const shown = await Effect.runPromise(command.show({ ...cfg, name: 'lab', domain: 'x', hub_domain: 'y' }));
    const converts = Object.fromEntries(
      checks.items.filter((c) => c.id.startsWith('convert')).map((c) => [c.id, c.severity]),
    );
    expect(converts['convert-sara-example-com']).toBe('ok');
    expect(converts['convert-omar-example-com']).toBe('warning');
    expect(OUT.messages).toContain('sara-example-com disk: ext4 → btrfs · Copying 40% · 11 of 27 GB · ~6 min left');
    expect(shown.conversions?.['omar-example-com']).toContain('Paused: the copy ran too long');
  });

  test('status and doctor show what each agent stores, as the hub does', async () => {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    mkdirSync(`${tmp}/hub/watch`, { recursive: true });
    const items = [
      { agent: 'sara', path: '', bytes: 3 * GIB },
      { agent: 'sara', path: 'home', bytes: 2 * GIB },
    ];
    writeFileSync(`${tmp}/hub/watch/usage.json`, JSON.stringify({ scan: { at: 5, items } }));
    expect(disks.stored(cfg)).toEqual([new Map<string, number>(), 0]); // an older scan measured file sizes
    writeFileSync(`${tmp}/hub/watch/usage.json`, JSON.stringify({ scan: { at: 5, items, stored: true } }));
    expect(disks.stored(cfg)).toEqual([new Map([['sara', 3 * GIB]]), 5]);
    const checks = new Checks();
    spyOn(disks.io, 'hostBytes').mockReturnValue(1000 * GIB);
    spyOn(disks, 'usage').mockReturnValue({ size: 60 * GIB, used: 9 * GIB, avail: 51 * GIB });
    await Effect.runPromise(doctorWith({ util: { isMount: () => Effect.succeed(true) } }).storage.storage(cfg, checks));
    const sara = checks.items.find((c) => c.id === 'storage-sara-example-com')?.message;
    expect(sara).toContain('9.0 of 60 GiB used, its agents store 3.0 GiB (last scan)');
  });

  test('the conversion moves only along its machine', async () => {
    const cfg = perPerson({}, temp());
    const p: convert.Progress = { state: 'done', at: 0, why: '', data: 0, started: 0 };
    const refused = convert.move(cfg, 'sara', p, 'copying');
    await refused.then(
      () => {
        throw new Error('the move was allowed');
      },
      (error: unknown) => {
        expect(error).toBeInstanceOf(IllegalStateError);
      },
    );
  });
});

// The background job against real image files (their content names their filesystem) and a real state file; mounts,
// rsync, Docker and the agents' turns are not.
interface Job {
  rsyncRcs?: number[];
  avail?: number;
  hostFrees?: number[]; // the host's free bytes at each check while the first copy runs
  busy?: boolean[]; // each is-an-agent-busy answer (then idle)
  locked?: number; // how many switches find another agentctl change running
  state?: convert.State; // a job that comes back to its progress
  staged?: boolean | string; // and its copy so far (true: a btrfs copy, or that image's content)
  lacks?: string[]; // commands not installed
  tmp?: string; // an earlier job's folder, to run it again
  progress?: string[]; // the first copy's rsync progress lines, one per watch
}

interface JobRun {
  calls: string[];
  fs: string;
  staged: boolean;
  warned: string[];
  state: string;
  feed: [string, string, boolean][];
  tmp: string;
  saves: convert.Progress[];
}

const SWITCH = ['stop', 'docker ps', 'systemctl', 'rsync --delete', 'umount', 'umount', 'fstab', 'mount', 'start'];

async function job({
  rsyncRcs = [],
  avail = 100 * GIB,
  hostFrees = [],
  busy = [],
  locked = 0,
  state,
  staged = false,
  lacks = [],
  tmp: earlier,
  progress = [],
}: Job = {}): Promise<JobRun> {
  const tmp = earlier ?? temp();
  const img = `${tmp}/sara.img`;
  const mnt = `${tmp}/mnt`;
  if (earlier === undefined) writeFileSync(img, 'ext4');
  if (staged !== false) writeFileSync(`${img}.btrfs`, staged === true ? 'btrfs' : staged);
  const u: disks.Unit = { name: 'sara', image: img, mount: mnt, size: '1g', stacks: ['agentlab-agent-sara'] };
  const cfg = perPerson({}, tmp);
  for (const a of cfg.agents) a.path = `${mnt}/${a.id}`; // on its disk, as the config resolves it
  if (state) saveProgress(cfg, 'sara', { state, at: 0, why: '', data: 0, started: 0 });
  const mounted = new Set([mnt]);
  const calls: string[] = [];
  const rcs = [...rsyncRcs];
  const states = ['running', 'running', 'exited'];
  const frees = [...hostFrees];
  const answers = [...busy];
  let locks = locked;
  const saves: convert.Progress[] = [];
  const lines = [...progress];
  const ticks: (() => void)[] = []; // each copy's: one per watch

  spyOn(util, 'run').mockImplementation((cmd) => {
    const name = cmd[0] === 'docker' ? cmd.slice(0, 2).join(' ') : (cmd[0] ?? '');
    calls.push(name);
    if (name === 'mount') mounted.add(cmd.at(-1) ?? '');
    if (name === 'umount') mounted.delete(cmd.at(-1) ?? '');
    return [0, ''];
  });
  spyOn(convert.spawner, 'copy').mockImplementation((cmd) => {
    calls.push(cmd.includes('--delete') ? 'rsync --delete' : 'rsync');
    const out = [...lines];
    lines.length = 0; // the first copy's
    const rc = rcs.shift() ?? 0;
    let rounds = Math.max(frees.length, progress.length);
    let exit: (code: number) => void = () => undefined;
    const exited = new Promise<number>((done) => {
      exit = done;
    });
    if (rounds <= 0) exit(rc);
    else {
      ticks.push(() => {
        rounds -= 1;
        if (rounds <= 0) exit(rc);
      });
    }
    return {
      exited,
      kill: () => {
        exit(-9);
      },
      lines: (onLine) => {
        for (const l of out) onLine(l);
        return Promise.resolve();
      },
      errors: () => Promise.resolve(''),
    };
  });
  let checks = 0;
  // the host (tmp): 200 GiB, so a 30 GiB reserve; the agent disk holds 10 GiB
  spyOn(disks.io, 'usage').mockImplementation((path) => {
    if (path === tmp) checks += 1;
    const free = path === tmp && checks > 1 && frees.length ? (frees.shift() ?? avail) : avail; // the first: before copying
    return { size: 200 * GIB, used: 10 * GIB, avail: free };
  });
  spyOn(disks, 'units').mockReturnValue([u]);
  spyOn(disks, 'create').mockImplementation((path, _size, _name, filesystem) => {
    calls.push('mkfs');
    writeFileSync(path, filesystem);
  });
  spyOn(disks, 'fsType').mockImplementation((path) => readFileSync(path, 'utf8'));
  spyOn(disks.io, 'isMount').mockImplementation((p) => mounted.has(p));
  spyOn(deploy, 'stackContainers').mockImplementation(() => [
    { state: states.shift() ?? 'exited' } as deploy.ContainerRow,
  ]);
  spyOn(deploy, 'stop').mockImplementation(() => {
    calls.push('stop');
    return Promise.resolve();
  });
  spyOn(deploy, 'start').mockImplementation(() => {
    calls.push('start');
    return Promise.resolve();
  });
  spyOn(disks, 'fstabBtrfs').mockImplementation(() => {
    calls.push('fstab');
  });
  spyOn(disks, 'device').mockReturnValue('7:0');
  spyOn(disks, 'mountedElsewhere').mockReturnValue([]);
  spyOn(disks, 'loopDevice').mockReturnValue(null);
  spyOn(deploy, 'agentBusy').mockImplementation(() => answers.shift() ?? false);
  spyOn(lock, 'openLock').mockReturnValue(99); // never the host's real change lock
  spyOn(lock, 'tryExclusive').mockImplementation(() => {
    if (locks <= 0) return true;
    locks -= 1;
    return false;
  });
  spyOn(lock, 'record').mockImplementation(() => undefined);
  spyOn(lock, 'close').mockImplementation(() => undefined);
  spyOn(util, 'which').mockImplementation((t) => (lacks.includes(t) ? null : `/usr/bin/${t}`));
  const realWrite = util.writeJson;
  spyOn(util, 'writeJson').mockImplementation((path, data, indent, mode) => {
    if (path.endsWith('/state/convert-sara.json')) saves.push({ ...(data as convert.Progress) });
    realWrite(path, data, indent, mode);
  });
  OUT.warnings = [];
  const sleep = (seconds: number): Promise<void> => {
    if (seconds === convert.WATCH_S) {
      for (const tick of ticks) tick();
    }
    return Promise.resolve();
  };
  const stopHost = hostEvents(tmp);
  try {
    await convert.job(cfg, 'sara', sleep);
  } finally {
    await stopHost();
  }
  const warned = [...OUT.warnings];
  mock.restore();
  let feed: [string, string, boolean][] = [];
  try {
    feed = readFileSync(`${tmp}/hub/watch/events.jsonl`, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { title: string; detail: string; ok: boolean })
      .map((e) => [e.title.replace(/^sara disk/, ''), e.detail, e.ok]);
  } catch {
    // no events
  }
  return {
    calls,
    fs: readFileSync(img, 'utf8'),
    staged: existsSync(`${img}.btrfs`),
    warned,
    state: convert.progress(cfg, 'sara')?.state ?? '',
    feed,
    tmp,
    saves,
  };
}

describe('DiskSizes: the conversion job', () => {
  test('it copies while the agents work, and stops them only for the last changes', async () => {
    const got = await job();
    expect(got.calls).toEqual(['mkfs', 'modprobe', 'mount', 'chattr', 'chattr', 'rsync', 'rsync', ...SWITCH]);
    expect([got.fs, got.staged, got.warned, got.state]).toEqual(['btrfs', false, [], 'done']);
    // each a line on the hub
    expect(got.feed.map(([title]) => title.split(' (')[0]?.split(';')[0])).toEqual([
      ': copying to btrfs',
      ': copied',
      ': switching to btrfs',
      ' is btrfs now',
    ]);
    expect(got.feed.at(-1)?.[1]).toBe('10 GiB on ext4, 10 GiB on btrfs (compressed)');
  });

  test('busy agents are waited for with catch-up passes, and never stopped mid-turn', async () => {
    const got = await job({ busy: Array.from({ length: 61 }, () => true) }); // busy past CATCH_UP_S: a catch-up pass, then idle
    expect(got.calls).toEqual(['mkfs', 'modprobe', 'mount', 'chattr', 'chattr', 'rsync', 'rsync', 'rsync', ...SWITCH]);
    expect(got.state).toBe('done');
  });

  test('a turn or another change starting before the switch sends it back to waiting', async () => {
    const got = await job({ busy: [false, true], locked: 1 }); // a turn began after the last pass; then an apply held the lock
    expect(got.calls.filter((c) => c === 'stop').length).toBe(1); // nobody stopped until the third try
    expect(got.calls.slice(0, 9)).toEqual([
      'mkfs',
      'modprobe',
      'mount',
      'chattr',
      'chattr',
      'rsync',
      'rsync',
      'rsync',
      'rsync',
    ]);
    expect(got.state).toBe('done');
  });

  test('a failed last copy brings the agents back on ext4, and keeps the copy for next time', async () => {
    const got = await job({ rsyncRcs: [0, 0, 23] });
    expect(got.calls.slice(-2)).toEqual(['rsync --delete', 'start']); // the ext4 disk was never unmounted
    expect([got.fs, got.staged, got.state]).toEqual(['ext4', true, 'paused']);
    expect(got.warned[0]).toContain('conversion paused: copying');
  });

  test('a failed first copy stops nobody', async () => {
    const got = await job({ rsyncRcs: [23] });
    expect(got.calls).not.toContain('stop');
    expect([got.fs, got.state]).toEqual(['ext4', 'paused']);
    expect((await job({ rsyncRcs: [24] })).fs).toBe('btrfs'); // a file gone mid live copy is fine
  });

  test('no room on the host for the copy changes nothing', async () => {
    const got = await job({ avail: 35 * GIB }); // 11 GiB to copy would leave 24: under the 30 GiB reserve
    expect([got.calls, got.fs, got.state]).toEqual([[], 'ext4', 'paused']);
    expect(got.warned[0]).toContain('needs room for a copy of 10 GiB and still its reserve (30 GiB)');
  });

  test('a host filling up mid-copy stops it at the reserve, and gives the space back', async () => {
    const got = await job({ hostFrees: [80 * GIB, 40 * GIB, 30 * GIB] }); // other agents write too
    expect([got.fs, got.staged, got.state]).toEqual(['ext4', false, 'paused']); // dropped at once
    expect(got.calls).not.toContain('stop');
    expect(got.warned[0]).toContain('the host came down to its reserve (30 GiB free)');
  });

  test('a job that comes back to its copy only catches up', async () => {
    const got = await job({ state: 'paused', staged: true }); // paused (a reboot): its copy so far is kept
    expect(got.calls).toEqual(['modprobe', 'mount', 'chattr', 'chattr', 'rsync', 'rsync', ...SWITCH]); // no new image
    expect(got.state).toBe('done');
  });

  test('without btrfs-progs nothing starts until it is installed', async () => {
    // an earlier attempt's mkfs.btrfs failed, leaving a half-made image and a paused state
    const got = await job({ state: 'paused', staged: '', lacks: ['mkfs.btrfs', 'btrfs'] });
    expect([got.calls, got.fs, got.staged, got.state]).toEqual([[], 'ext4', false, 'blocked']);
    expect(got.feed.length).toBe(1);
    const [title, detail, ok] = got.feed[0] ?? [];
    expect(title).toBe(': btrfs conversion waits for btrfs-progs (not installed yet; nothing was copied)');
    expect(detail).toContain('the next agentctl update or apply installs it');
    expect(ok).toBe(true); // waiting for a fix, not a failure
    const again = await job({ lacks: ['mkfs.btrfs'], tmp: got.tmp }); // the next apply, still without it
    expect([again.calls, again.state, again.feed.length]).toEqual([[], 'blocked', 1]); // told once
    const done = await job({ tmp: got.tmp }); // installed: it starts by itself
    expect([done.fs, done.state]).toEqual(['btrfs', 'done']);
    expect(done.calls.slice(0, 3)).toEqual(['mkfs', 'modprobe', 'mount']);
  });

  test('only a half-made image is cleaned up', async () => {
    const kept = await job({ state: 'paused', staged: true, lacks: ['btrfs'] }); // a btrfs copy so far stays for later
    expect([kept.fs, kept.staged, kept.state]).toEqual(['ext4', true, 'blocked']);
    const tmp = temp();
    const s = new convert.Staged({ name: 'sara', image: `${tmp}/sara.img`, mount: `${tmp}/mnt`, size: '', stacks: [] });
    writeFileSync(s.old, ''); // even a live disk blkid can't read is never touched
    writeFileSync(s.image, '');
    spyOn(disks, 'fsType').mockReturnValue('');
    const mountedNow = spyOn(disks.io, 'isMount').mockReturnValue(true);
    s.discardUnmade(); // mounted: in use, left alone
    expect(existsSync(s.image)).toBe(true);
    mountedNow.mockReturnValue(false);
    s.discardUnmade();
    expect([existsSync(s.image), existsSync(s.old)]).toEqual([false, true]);
  });
});

describe('DiskSizes: unmounting and the filesystem', () => {
  test('copies of the mount in other namespaces are found, one process each', () => {
    const proc = temp();
    const mounts: Record<string, [string, string[]]> = {
      '1': ['mnt:[1]', ['36 1 8:1 / / rw', '40 36 7:0 / /opt/agents rw']], // the host's
      '2': ['mnt:[1]', ['40 36 7:0 / /opt/agents rw']], // the same namespace again
      '30': ['mnt:[9]', ['1 0 7:0 / /opt/agents rw', '2 1 7:0 /people/x /opt/agents/people/x rw']], // resolved's
      '41': ['mnt:[5]', ['1 0 8:1 / / rw']], // another disk only
    };
    for (const [pid, [ns, lines]] of Object.entries(mounts)) {
      mkdirSync(`${proc}/${pid}/ns`, { recursive: true });
      symlinkSync(ns, `${proc}/${pid}/ns/mnt`);
      writeFileSync(`${proc}/${pid}/mountinfo`, `${lines.join('\n')}\n`);
    }
    expect(disks.mountedElsewhere('7:0', proc)).toEqual([
      ['1', '/opt/agents'],
      ['30', '/opt/agents/people/x'],
      ['30', '/opt/agents'],
    ]);
  });

  async function unmount(attached: boolean): Promise<string[]> {
    const calls: string[] = [];
    spyOn(disks, 'device').mockReturnValue('7:0');
    spyOn(disks, 'mountedElsewhere').mockReturnValue([['30', '/opt/agents']]);
    spyOn(disks, 'loopDevice').mockReturnValue(attached ? '/dev/loop0' : null);
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd.join(' '));
      return [0, ''];
    });
    try {
      await disks.unmount('/opt/agents', '/opt/pool.img', () => Promise.resolve());
    } finally {
      mock.restore();
    }
    return calls;
  }

  test('the disk is unmounted in every namespace before anything works on it', async () => {
    expect(await unmount(false)).toEqual(['umount /opt/agents', 'nsenter -t 30 -m umount /opt/agents']);
    // a copy that would not go: nothing works on the disk
    expect(unmount(true)).rejects.toThrow(/still in use after unmounting it: \/opt\/agents \(pid 30\)/);
  });

  test('busy database folders lose copy-on-write, on btrfs only', () => {
    const tmp = temp();
    const calls: string[] = [];
    let fs = 'btrfs';
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd.join(' '));
      if (cmd[0] === 'stat') return [0, fs === 'btrfs' ? 'btrfs' : 'ext2/ext3'];
      return [0, cmd[0] === 'lsattr' ? '---------------------- x' : ''];
    });
    const agent = `${tmp}/agent`;
    mkdirSync(agent);
    expect(disks.wantsNocow(agent, 'home/.t3/userdata')).toBe(true); // missing: made with the flag
    disks.nocow(agent, 'home/.t3/userdata');
    expect(statSync(`${agent}/home/.t3/userdata`).isDirectory()).toBe(true);
    expect(calls).toContain('chattr +C .'); // run inside the folder opened without following links
    expect(disks.wantsNocow(agent, 'home/.t3/userdata')).toBe(true); // lsattr (faked) shows no C yet
    fs = 'ext4';
    expect(disks.wantsNocow(agent, 'home/.t3/userdata')).toBe(false); // ext4 has no copy-on-write to turn off
  });

  test.each(disks.NOCOW)('a link the agent put in %s is never followed: the place it points at is untouched', (sub) => {
    const tmp = temp();
    const calls: { cmd: string; cwd: string }[] = [];
    spyOn(util, 'run').mockImplementation((cmd, opts) => {
      calls.push({ cmd: cmd.join(' '), cwd: opts?.cwd ?? '' });
      return [0, cmd[0] === 'stat' ? 'btrfs' : '---------------------- .'];
    });
    const agent = `${tmp}/agent`;
    const outside = `${tmp}/outside`;
    mkdirSync(`${agent}/home`, { recursive: true });
    mkdirSync(outside);
    const first = sub.split('/').slice(0, 2).join('/'); // ~/.t3 or ~/.local
    symlinkSync(outside, `${agent}/${first}`);
    expect(() => disks.wantsNocow(agent, sub)).toThrow(`${agent}/${first} is a symlink`);
    expect(() => {
      disks.nocow(agent, sub);
    }).toThrow(/remove or rename .* then run agentctl apply again/);
    expect(readdirSync(outside)).toEqual([]);
    expect(statSync(outside).uid).toBe(process.getuid?.() ?? 0); // never handed to the agent
    expect(calls.filter((c) => c.cmd.startsWith('chattr'))).toEqual([]);
  });

  test('a converted image mounted from fstab boots as btrfs', () => {
    const tmp = temp();
    writeFileSync(
      `${tmp}/fstab`,
      '# /opt/homelab/agents-pool.img x ext4\nUUID=1 / ext4 defaults 0 1\n' +
        '/opt/homelab/agents-pool.img  /opt/homelab/agents  ext4  loop,noatime,nofail  0  2\n',
    );
    disks.fstabBtrfs('/opt/homelab/agents-pool.img', `${tmp}/fstab`);
    const lines = readFileSync(`${tmp}/fstab`, 'utf8').split('\n');
    expect(lines.slice(0, 2)).toEqual(['# /opt/homelab/agents-pool.img x ext4', 'UUID=1 / ext4 defaults 0 1']); // untouched
    expect(lines[2]).toBe(
      '/opt/homelab/agents-pool.img  /opt/homelab/agents  btrfs  loop,noatime,nofail,compress=zstd:1  0  0',
    );
  });
});
