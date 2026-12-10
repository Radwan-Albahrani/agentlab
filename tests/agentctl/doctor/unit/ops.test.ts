// Ported from cli/tests/test_cli.py: Migration's operational cases (isolation, Coolify, backups, the change lock,
// adopting signed-in agents) and DoctorHost.
import { afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import * as apply from '#agentctl/src/features/apply/command.ts';
import * as backup from '#agentctl/src/features/backups/utils/backup.ts';
import * as coolify from '#agentctl/src/features/stacks/utils/coolify.ts';
import { columnValues, holdLock, makeDatabase, walWriter } from '#agentctl/src/features/backups/utils/sqlite.ts';
import * as deploy from '#agentctl/src/features/stacks/utils/deploy.ts';
import * as doctor from '#agentctl/src/features/doctor/command.ts';
import { type Check, Checks } from '#agentctl/src/features/stacks/utils/health.ts';
import * as lock from '#agentctl/src/utils/lock.ts';
import { oneAtATime, parseArgs } from '#agentctl/src/main.ts';
import * as preflight from '#agentctl/src/features/setup/utils/preflight.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { Failed, OUT, Plan } from '#agentctl/src/utils/util.ts';
import * as wslhost from '#agentctl/src/features/safeguards/utils/wslhost.ts';
import { BASE, byId, ONE, quiet, REPO, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

beforeAll(() => {
  spyOn(wslhost, 'isWsl').mockReturnValue(false);
  quiet();
});

afterEach(() => {
  quiet();
});

describe('Migration (operations)', () => {
  test('apply takes agents off extra networks', async () => {
    const cfg = resolve(ONE);
    const run = spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd[0] === 'docker' && cmd[1] === 'ps') {
        return [0, cmd.includes('label=com.docker.compose.project=agentlab-agent-sara') ? 'c1' : ''];
      }
      return [0, `running ${JSON.stringify({ 'agentlab-sara': {}, coolifyuuid: {} })}`];
    });
    try {
      await deploy.isolate(cfg, new Plan(true));
    } finally {
      run.mockRestore();
    }
    expect(OUT.changes.map((c) => c.command)).toEqual([['docker', 'network', 'disconnect', 'coolifyuuid', 'c1']]);
  });

  test('a container being removed is waited out, and its successor is the one connected', async () => {
    const cfg = resolve(ONE);
    let replaced = false;
    const run = spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd[0] === 'docker' && cmd[1] === 'ps') return [0, replaced ? 'new' : 'old'];
      if (cmd.at(-1) === 'old') {
        replaced = true;
        return [0, 'removing {}'];
      }
      return [0, 'running {}'];
    });
    try {
      expect(await deploy.serviceNetworks(cfg, 'agentlab-core', 'hub', async () => {})).toEqual([['new', {}]]);
    } finally {
      run.mockRestore();
    }
  });

  test("Coolify's plain-text answers", async () => {
    const [d, done] = tempDir();
    try {
      writeFileSync(`${d}/coolify.token`, 't');
      const cfg = resolve(BASE, { coolify__token_file: `${d}/coolify.token` });
      const answer = (body: string) => (): Promise<Response> => Promise.resolve(new Response(body));
      expect(await new coolify.Api(cfg, answer('4.5.3')).call('GET', '/version')).toBe('4.5.3');
      expect(await new coolify.Api(cfg, answer('[{"uuid": "u"}]')).call('GET', '/servers')).toEqual([{ uuid: 'u' }]);
    } finally {
      done();
    }
  });

  test('backups keep the hub state', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      mkdirSync(`${d}/hub/data`, { recursive: true });
      writeFileSync(`${d}/hub/data/notify.json`, '{"device": "x"}');
      const t3 = `${cfg.agents[0]?.path ?? ''}/home/.t3/userdata`;
      mkdirSync(t3, { recursive: true });
      makeDatabase(`${t3}/statev2.sqlite`, 't', [1]);
      writeFileSync(`${d}/cluster.toml`, ONE);
      const out = await backup.runBackup(cfg, `${d}/cluster.toml`, new Date(2026, 0, 2));
      expect(out.databases).toBe(1);
      expect(JSON.parse(readFileSync(`${d}/backups/2026-01-02/hub/notify.json`, 'utf8'))).toEqual({ device: 'x' });
    } finally {
      done();
    }
  });

  test('backups keep the secrets, state and bark folders, owner only', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      for (const [name, file] of [
        ['secrets', 'tokens/gate.key'],
        ['state', 'host.json'],
        ['bark', 'bark.db.json'],
      ] as const) {
        mkdirSync(dirname(`${d}/${name}/${file}`), { recursive: true });
        writeFileSync(`${d}/${name}/${file}`, name, { mode: 0o644 });
      }
      symlinkSync('/etc/hostname', `${d}/secrets/link`);
      writeFileSync(`${d}/cluster.toml`, ONE);
      await backup.runBackup(cfg, `${d}/cluster.toml`, new Date(2026, 0, 2));
      const set = `${d}/backups/2026-01-02`;
      expect(readFileSync(`${set}/secrets/tokens/gate.key`, 'utf8')).toBe('secrets');
      expect(readFileSync(`${set}/state/host.json`, 'utf8')).toBe('state');
      expect(readFileSync(`${set}/bark/bark.db.json`, 'utf8')).toBe('bark');
      expect(existsSync(`${set}/secrets/link`)).toBe(false);
      for (const p of ['secrets', 'secrets/tokens', 'state', 'bark'])
        expect(statSync(`${set}/${p}`).mode & 0o777).toBe(0o700);
      for (const p of ['secrets/tokens/gate.key', 'state/host.json', 'bark/bark.db.json']) {
        expect(statSync(`${set}/${p}`).mode & 0o777).toBe(0o600);
      }
    } finally {
      done();
    }
  });

  test('backups are kept under their cap: the oldest sets go first, the newest always stays', () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      const set = (date: string): void => {
        mkdirSync(`${d}/backups/${date}`, { recursive: true });
        writeFileSync(`${d}/backups/${date}/state.sqlite`, Buffer.alloc(100 * 1024, 1));
      };
      for (const date of ['2026-01-01', '2026-01-02', '2026-01-03']) set(date);
      mkdirSync(`${d}/backups/notes`); // not a set: never counted or removed
      const one = backup.setSizes(cfg)[0]?.[1] ?? 0;
      expect(one).toBeGreaterThanOrEqual(100 * 1024);
      const fits = backup.capBackups(cfg, 2.5 * one);
      expect(fits.gone.map(([date]) => date)).toEqual(['2026-01-01']);
      expect(backup.newestTooBig(fits)).toBe('');
      expect(readdirSync(`${d}/backups`).sort()).toEqual(['2026-01-02', '2026-01-03', 'notes']);
      const tight = backup.capBackups(cfg, one / 2);
      expect(tight.gone.map(([date]) => date)).toEqual(['2026-01-02']);
      expect(readdirSync(`${d}/backups`).sort()).toEqual(['2026-01-03', 'notes']);
      expect(backup.newestTooBig(tight)).toContain('the newest backup alone takes');
      expect(backup.capBackups(cfg, one / 2).gone).toEqual([]);
      expect(backup.backupsCap(cfg)).toBeGreaterThan(0);
    } finally {
      done();
    }
  });

  test('backups skip empty files', () => {
    const [d, done] = tempDir();
    try {
      writeFileSync(`${d}/server-owner.sqlite`, ''); // T3's single-instance lock: 0 bytes
      writeFileSync(`${d}/state.sqlite`, 'SQLite format 3\0');
      expect(backup.databases(d)).toEqual(['state.sqlite']);
    } finally {
      done();
    }
  });

  test('a change stuck behind the lock gives up, naming the holder', async () => {
    const [d, done] = tempDir();
    try {
      const path = `${d}/lock`;
      writeFileSync(path, '4242 backup run\n');
      // the holder is another process: a child takes the lock and keeps it while this one tries
      const child = Bun.spawn(['setsid', 'flock', '-x', path, 'sh', '-c', `touch ${d}/held; sleep 30`]);
      try {
        for (let i = 0; i < 250 && !existsSync(`${d}/held`); i++) await Bun.sleep(20);
        const args = parseArgs(['apply']);
        const work = (): Promise<void> => Promise.resolve();
        const err = await oneAtATime(args, ['apply'], 0, work, path).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Failed);
        expect((err as Failed).message).toContain('pid 4242 (agentctl backup run)');
      } finally {
        process.kill(-child.pid, 'SIGKILL'); // its whole group: the shell holds the lock too
        await child.exited;
      }
      // the killed group lets go of the lock a moment after the child itself has exited
      const fd = await oneAtATime(parseArgs(['apply']), ['apply'], 5, (s) => Bun.sleep(s * 1000), path);
      expect(fd).toBeNumber();
      expect(readFileSync(path, 'utf8').startsWith(`${process.pid} `)).toBe(true);
      lock.letGo();
    } finally {
      done();
    }
  }, 20_000); // the second take may wait its 5 s for the lock

  test('a re-run its holder started takes it as it is, and one of any other process waits', async () => {
    const [d, done] = tempDir();
    try {
      const path = `${d}/lock`;
      const fd = await oneAtATime(parseArgs(['apply']), ['apply'], 5, (s) => Bun.sleep(s * 1000), path);
      expect(fd).toBeNumber(); // this process holds the lock, as an update does while its pulled code runs
      const main = join(REPO, 'apps', 'agentctl', 'src', 'main.ts');
      const script = (path: string): string => `
        import { oneAtATime, parseArgs } from ${JSON.stringify(main)};
        try {
          const got = await oneAtATime(parseArgs(['apply']), ['apply'], 0, () => Promise.resolve(), ${JSON.stringify(path)});
          console.log('took ' + String(got));
        } catch (e) { console.log('failed ' + (e as Error).message.slice(0, 20)); }
      `;
      const asChild = Bun.spawnSync([process.execPath, '-e', script(path)], { stdout: 'pipe' });
      expect(asChild.stdout.toString().trim()).toBe('took undefined'); // no wait, no second hold
      writeFileSync(path, `4242 other\n`); // another holder's pid: this child is no run of it
      const asOther = Bun.spawnSync([process.execPath, '-e', script(path)], { stdout: 'pipe' });
      expect(asOther.stdout.toString().trim()).toStartWith('failed gave up after 0 h');
      lock.letGo();
    } finally {
      done();
    }
  }, 20_000);

  test("a command further down than the holder's direct child takes the lock as it is, told by the holder's pid", async () => {
    const [d, done] = tempDir();
    try {
      const path = `${d}/lock`;
      const fd = await oneAtATime(parseArgs(['apply']), ['apply'], 5, (s) => Bun.sleep(s * 1000), path);
      expect(fd).toBeNumber();
      const main = join(REPO, 'apps', 'agentctl', 'src', 'main.ts');
      // a grandchild (a rollback's reload under the pulled re-run): its parent is a shell, not the holder
      const script = `
        import { oneAtATime, parseArgs } from ${JSON.stringify(main)};
        try {
          const got = await oneAtATime(parseArgs(['reload']), ['reload'], 0, () => Promise.resolve(), ${JSON.stringify(path)});
          console.log('took ' + String(got));
        } catch (e) { console.log('failed ' + (e as Error).message.slice(0, 20)); }
      `;
      const grandchild = (holder: string): string =>
        Bun.spawnSync(['sh', '-c', `${JSON.stringify(process.execPath)} -e "$SCRIPT"; true`], {
          stdout: 'pipe',
          env: { ...process.env, SCRIPT: script, [util.LOCK_HOLDER_ENV]: holder },
        })
          .stdout.toString()
          .trim();
      expect(grandchild(String(process.pid))).toBe('took undefined');
      expect(grandchild('4242')).toStartWith('failed gave up after 0 h'); // another pid's name for the lock is no pass
      lock.letGo();
    } finally {
      done();
    }
  }, 20_000);

  test('reads and dry runs never wait for the lock', async () => {
    for (const argv of [['status'], ['agent', 'list'], ['apply', '--dry-run'], ['storage', 'convert', 'pool']]) {
      expect(await oneAtATime(parseArgs(argv), argv, 0, () => Promise.resolve(), '/nonexistent/lock')).toBeUndefined();
    }
  });

  test('a locked database fails its copy instead of hanging the backup', () => {
    const [d, done] = tempDir();
    try {
      makeDatabase(`${d}/a.db`, 't', [1]);
      const release = holdLock(`${d}/a.db`, 't');
      const started = performance.now();
      expect(() => {
        backup.copyDb(d, 'a.db', `${d}/out/a.db`, 0.2);
      }).toThrow('gave up after 0.2 s');
      expect(performance.now() - started).toBeLessThan(5000);
      expect(readdirSync(`${d}/out`)).toEqual([]); // no half copy left behind
      release();
      backup.copyDb(d, 'a.db', `${d}/out/a.db`);
      expect(columnValues(`${d}/out/a.db`, 't', 'x')).toEqual([1]);
    } finally {
      done();
    }
  });

  test("a backup never copies a database an agent's link points to", async () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      const agent = cfg.agents[0]?.path ?? '';
      mkdirSync(`${d}/outside/userdata`, { recursive: true });
      makeDatabase(`${d}/outside/userdata/other.sqlite`, 't', [7]); // a host's or another agent's
      makeDatabase(`${d}/outside/lone.sqlite`, 't', [8]);
      mkdirSync(`${agent}/home/.t3`, { recursive: true });
      symlinkSync(`${d}/outside/userdata`, `${agent}/home/.t3/userdata`); // a linked folder
      symlinkSync(`${d}/outside/lone.sqlite`, `${agent}/home/.t3/state.sqlite`); // a linked file
      expect(backup.databases(agent, backup.T3_DIR)).toEqual([]);
      expect(() => {
        backup.copyDb(agent, `${backup.T3_DIR}/state.sqlite`, `${d}/out/state.sqlite`);
      }).toThrow('not a plain file');
      expect(() => {
        backup.copyDb(agent, `${backup.T3_DIR}/userdata/other.sqlite`, `${d}/out/other.sqlite`);
      }).toThrow();
      expect(readdirSync(`${d}/out`)).toEqual([]);
      // the whole .t3 a link: nothing is backed up from it
      rmSync(`${agent}/home/.t3`, { recursive: true });
      symlinkSync(`${d}/outside`, `${agent}/home/.t3`);
      writeFileSync(`${d}/cluster.toml`, ONE);
      const out = await backup.runBackup(cfg, `${d}/cluster.toml`, new Date(2026, 0, 2));
      expect(out.databases).toBe(0);
      expect(existsSync(`${d}/backups/2026-01-02/agents`)).toBe(false);
    } finally {
      done();
    }
  });

  test('a copy that hangs (a FIFO swapped in) is stopped and fails only that database', () => {
    const [d, done] = tempDir();
    const run = spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd.some((c) => c.endsWith('vacuum.ts'))) {
        writeFileSync(`${d}/out/a.db.tmp`, 'half');
        throw new util.TimeoutExpired(`${cmd.join(' ')} timed out`);
      }
      return [0, ''];
    });
    try {
      expect(() => {
        backup.copyDb(d, 'a.db', `${d}/out/a.db`, 1);
      }).toThrow(`its copy hung (stopped after ${1 + backup.HANG_S} s)`);
      expect(run.mock.calls[0]?.[1]).toMatchObject({ timeout: 1 + backup.HANG_S });
      expect(readdirSync(`${d}/out`)).toEqual([]);
    } finally {
      run.mockRestore();
      done();
    }
  });

  test('a live database in WAL mode is copied with what its WAL holds', () => {
    const [d, done] = tempDir();
    try {
      makeDatabase(`${d}/a.db`, 't', [1]);
      const close = walWriter(`${d}/a.db`, 't', 2);
      try {
        expect(existsSync(`${d}/a.db-wal`)).toBe(true);
        backup.copyDb(d, 'a.db', `${d}/out/a.db`);
      } finally {
        close();
      }
      expect(columnValues(`${d}/out/a.db`, 't', 'x')).toEqual([1, 2]);
    } finally {
      done();
    }
  });

  test("a restore never writes through a link in the agent's folder", () => {
    const [d, done] = tempDir();
    try {
      const agent = `${d}/agent`;
      mkdirSync(`${d}/outside`, { recursive: true });
      writeFileSync(`${d}/outside/statev2.sqlite`, 'host');
      writeFileSync(`${d}/outside/dump.rdb`, 'host');
      writeFileSync(`${d}/saved.sqlite`, 'restored');
      writeFileSync(`${d}/saved.rdb`, 'snapshot');
      mkdirSync(`${agent}/home/.t3`, { recursive: true });
      symlinkSync(`${d}/outside`, `${agent}/home/.t3/userdata`);
      expect(() => {
        backup.putBack(agent, 'userdata/statev2.sqlite', `${d}/saved.sqlite`);
      }).toThrow();
      // a link where the file goes is replaced, never written through
      symlinkSync(`${d}/outside/statev2.sqlite`, `${agent}/home/.t3/state.sqlite`);
      backup.putBack(agent, 'state.sqlite', `${d}/saved.sqlite`);
      expect(readFileSync(`${agent}/home/.t3/state.sqlite`, 'utf8')).toBe('restored');
      mkdirSync(`${agent}/home/.local/state/agent`, { recursive: true });
      symlinkSync(`${d}/outside`, `${agent}/home/${backup.AGENT_QUEUE_DIR}`);
      expect(() => {
        backup.putBackQueue(agent, `${d}/saved.rdb`, '2026-01-02');
      }).toThrow();
      expect(readFileSync(`${d}/outside/statev2.sqlite`, 'utf8')).toBe('host');
      expect(readFileSync(`${d}/outside/dump.rdb`, 'utf8')).toBe('host');
      expect(readdirSync(`${d}/outside`).sort()).toEqual(['dump.rdb', 'statev2.sqlite']);
    } finally {
      done();
    }
  });

  test('adopt only signed-in agents', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(BASE);
      const signed = { ...cfg.agents[0], id: 'a', path: `${d}/a` } as (typeof cfg.agents)[number];
      const fresh = { ...cfg.agents[0], id: 'b', path: `${d}/b` } as (typeof cfg.agents)[number];
      mkdirSync(`${d}/a/home/.codex`, { recursive: true });
      mkdirSync(`${d}/b/home`, { recursive: true });
      writeFileSync(`${d}/a/home/.codex/auth.json`, '{}');
      writeFileSync(`${d}/b/home/.claude.json`, '{"numStartups": 1}');
      expect(await apply.adopt(signed, new Plan(false))).toBe(true);
      expect(await apply.adopt(signed, new Plan(false))).toBe(false);
      expect(await apply.adopt(fresh, new Plan(false))).toBe(false);
      expect(existsSync(`${d}/a/home/.config/agent/onboarded`)).toBe(true);
      expect(existsSync(`${d}/b/home/.config`)).toBe(false);
      writeFileSync(`${d}/b/home/.claude.json`, '{"oauthAccount": {"emailAddress": "sara@example.com"}}');
      expect(apply.signedIn(`${d}/b/home`)).toBe(true);
    } finally {
      done();
    }
  });
});

describe('DoctorHost', () => {
  function host(os: string, kernel: string, isolation = 'sysbox'): Record<string, Check> {
    const cfg = resolve(BASE, { cluster__isolation: isolation });
    const c = new Checks();
    const spies = [
      spyOn(doctor.host, 'osRelease').mockReturnValue(os),
      spyOn(doctor.host, 'release').mockReturnValue(kernel),
      spyOn(doctor.host, 'memTotal').mockReturnValue(256 * 2 ** 30),
    ];
    try {
      doctor.hostChecks(cfg, c);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    return byId(c.items);
  }
  const ubuntu = 'PRETTY_NAME="Ubuntu 24.04 LTS"\nID=ubuntu\nVERSION_ID="24.04"\n';

  test('Debian 13 with its 6.12 kernel is fine', () => {
    const got = host('PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nID=debian\nVERSION_ID="13"\n', '6.12.0-1-amd64');
    expect([got['os']?.ok, got['kernel']?.ok]).toEqual([true, true]);
    expect(got['os']?.message).toBe('OS: Debian GNU/Linux 13 (trixie)');
  });

  test('kernel thresholds for Sysbox', () => {
    expect(host(ubuntu, '5.15.0')['kernel']?.severity).toBe('warning');
    expect(host(ubuntu, '5.10.0')['kernel']?.severity).toBe('error');
    expect(host(ubuntu, '5.10.0', 'unconfined')['kernel']?.ok).toBe(true);
  });

  test("room on each filesystem holding Docker's, containerd's or agentlab's data: 80% warns, 95% fails", () => {
    const GB = 1e9;
    const fs: Record<string, { dev: number; used: number; avail: number }> = {
      '/var/lib/docker': { dev: 1, used: 85 * GB, avail: 15 * GB },
      '/var/lib/containerd': { dev: 1, used: 85 * GB, avail: 15 * GB },
      '/srv/agentlab': { dev: 2, used: 96 * GB, avail: 4 * GB },
    };
    const c = new Checks();
    const spies = [
      spyOn(doctor.host, 'dockerRoot').mockReturnValue('/var/lib/docker'),
      spyOn(doctor.host, 'filesystem').mockImplementation((path) => fs[path] ?? null),
    ];
    try {
      doctor.room(resolve(), c);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(c.items.map((i) => [i.id, i.severity, i.message])).toEqual([
      [
        'room-/var/lib/docker',
        'warning',
        'disk room for /var/lib/docker, /var/lib/containerd: 85 GB used, 15 GB free (85%)',
      ],
      ['room-/srv/agentlab', 'error', 'disk room for /srv/agentlab: 96 GB used, 4.0 GB free (96%)'],
    ]);
    expect(c.items[1]?.fix).toStartWith('past 95% writes start failing: free space (sudo agentctl storage clean)');
  });

  test('a base package added after the install is named with its fix', () => {
    const c = new Checks();
    const spies = [
      spyOn(preflight, 'problems').mockReturnValue([]),
      spyOn(preflight, 'missingBase').mockReturnValue(['btrfs-progs']),
    ];
    try {
      doctor.prerequisites(resolve(), c);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    const got = byId(c.items)['host-base'];
    expect([got?.ok, got?.message]).toEqual([false, 'host packages not installed: btrfs-progs']);
    expect(got?.fix).toContain('sudo agentctl update');
    expect(got?.fix).toContain('apt-get install -y btrfs-progs');
  });

  test('an old Sysbox drop-in is flagged', () => {
    const [d, done] = tempDir();
    const dropin = `${d}/agentlab.conf`;
    writeFileSync(dropin, 'ExecStart=/usr/bin/sysbox-mgr --subid-range-size 262144\n');
    const before = doctor.host.oldSysboxDropin;
    doctor.host.oldSysboxDropin = dropin;
    const c = new Checks();
    const spies = [
      spyOn(util, 'run').mockReturnValue([0, '{"sysbox-runc":{}}']),
      spyOn(doctor.host, 'active').mockReturnValue(true),
    ];
    try {
      doctor.sysbox(c);
    } finally {
      for (const s of spies) s.mockRestore();
      doctor.host.oldSysboxDropin = before;
      done();
    }
    const got = byId(c.items);
    expect(got['sysbox']?.ok).toBe(true);
    expect(got['sysbox-dropin']?.ok).toBe(false);
    expect(got['sysbox-dropin']?.fix).toContain('agentctl install --only sysbox');
  });

  test('tasks hung dying or dumping core are flagged with their container', async () => {
    const cid = 'a'.repeat(64);
    const tasks: Record<string, [string, string, number, string][]> = {
      '100': [
        ['100', 'D', 0, 'wait_task_inactive'],
        ['101', 'D', 0x4, 'do_exit'],
      ], // the qemu of #31
      '200': [['200', 'D', 0x4, 'do_exit']], // dying while it flushes, gone on the second look
      '300': [['300', 'D', 0, 'io_schedule']], // an ordinary disk wait
      '400': [['400', 'S', 0x4, 'do_wait']],
    };
    const [proc, done] = tempDir();
    const c = new Checks();
    const run = spyOn(util, 'run').mockReturnValue([0, `${cid} agent-demo\n`]);
    try {
      for (const [pid, threads] of Object.entries(tasks)) {
        for (const [tid, state, flags, wchan] of threads) {
          mkdirSync(`${proc}/${pid}/task/${tid}`, { recursive: true });
          writeFileSync(
            `${proc}/${pid}/task/${tid}/stat`,
            `${tid} (qemu-system-x86) ${state} 1 1 1 0 -1 ${flags} 0 0\n`,
          );
          writeFileSync(`${proc}/${pid}/task/${tid}/wchan`, wchan);
        }
        writeFileSync(`${proc}/${pid}/cgroup`, `0::/system.slice/docker-${cid}.scope\n`);
      }
      const recover = (): Promise<void> => {
        writeFileSync(`${proc}/200/task/200/stat`, '200 (qemu-system-x86) R 1 1 1 0 -1 4 0 0\n');
        return Promise.resolve();
      };
      await doctor.stuck(c, proc, recover);
    } finally {
      run.mockRestore();
      done();
    }
    expect(c.items.length).toBe(1);
    const got = c.items[0];
    expect([got?.id, got?.severity]).toEqual(['stuck-tasks', 'warning']);
    expect(got?.message).toBe('stuck in the kernel, unkillable: pid 100 qemu-system-x86 (dumping core, agent-demo)');
    expect(got?.fix).toContain('forced reset');
  });

  test('no stuck tasks, no check', async () => {
    const [proc, done] = tempDir();
    const c = new Checks();
    try {
      await doctor.stuck(c, proc, () => {
        throw new Error('no second look without a first find');
      });
    } finally {
      done();
    }
    expect(c.items).toEqual([]);
  });
});
