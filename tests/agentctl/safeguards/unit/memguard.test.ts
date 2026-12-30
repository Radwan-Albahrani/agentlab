// The memory guard (memguard.sh) over a fake /proc and cgroup tree: the script is sourced, with `kill` and `nap`
// replaced, so nothing is ever signalled and nothing waits.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dirname, '../../../../apps/agentctl/src/features/safeguards/utils/memguard.sh');
const GIB = 1024 ** 3;
const PAGE = 4096;

let root: string;
const proc = (): string => join(root, 'proc');
const slice = (): string => join(root, 'slice');
const AGENT = 'docker-abc123abc123.scope';
const cg = (name = AGENT): string => join(slice(), name);

interface Process {
  pid: number;
  sid: number;
  comm?: string;
  gb?: number; // anonymous memory
  argv?: string[];
  env?: string[];
  start?: number;
  state?: string;
}

function stat({ pid, sid, comm = 'bun', start = 1000 + pid, state = 'S' }: Process): string {
  // state ppid pgrp session ... starttime (field 22)
  return `${pid} (${comm}) ${state} 1 ${sid} ${sid} ${'0 '.repeat(15)}${start} 0 0\n`;
}

function addProcess(p: Process, group = AGENT): void {
  const dir = join(proc(), String(p.pid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stat'), stat(p));
  const pages = Math.round(((p.gb ?? 0.01) * GIB) / PAGE);
  writeFileSync(join(dir, 'statm'), `999999 ${pages + 100} 100 1 0 1 0\n`);
  writeFileSync(join(dir, 'cmdline'), (p.argv ?? ['bun']).map((a) => `${a}\0`).join(''));
  writeFileSync(join(dir, 'environ'), (p.env ?? []).map((a) => `${a}\0`).join(''));
  mkdirSync(cg(group), { recursive: true });
  writeFileSync(join(cg(group), 'cgroup.procs'), `${p.pid}\n`, { flag: 'a' });
}

function group(name: string, { current = 16 * GIB, max = 18 * GIB, full = 0 } = {}): void {
  mkdirSync(cg(name), { recursive: true });
  writeFileSync(join(cg(name), 'memory.stat'), `anon ${current}\nfile ${max - current}\n`);
  writeFileSync(join(cg(name), 'memory.max'), `${max}\n`);
  writeFileSync(join(cg(name), 'memory.pressure'), `some avg10=90 x\nfull avg10=${full.toFixed(2)} avg60=0\n`);
  writeFileSync(join(cg(name), 'cgroup.procs'), '', { flag: 'a' });
}

function hostPressure(full: number): void {
  writeFileSync(join(proc(), 'pressure', 'memory'), `some avg10=90 x\nfull avg10=${full.toFixed(2)} avg60=0\n`);
}

// Runs `code` after sourcing the script. A signalled process is gone unless `SURVIVES` lists it.
function run(code: string, env: Record<string, string> = {}): string {
  const shell = `
    source "${SCRIPT}"
    kill() {
      echo "kill $*"
      [[ " $SURVIVES " == *" $2 "* ]] || { [[ $1 == -KILL || " $STUBBORN " != *" $2 "* ]] && rm -r "$PROC/$2"; }
    }
    nap() { echo "nap $1"; }
    PAGE=${PAGE}
    ${code}
  `;
  const got = Bun.spawnSync(['bash', '-c', shell], {
    env: {
      PATH: process.env['PATH'] ?? '',
      PROC: proc(),
      SLICE: slice(),
      RUNTIME_DIRECTORY: join(root, 'state'),
      KILL_LOG: join(root, 'kills.jsonl'),
      ...env,
    },
  });
  expect(got.stderr.toString()).toBe('');
  return got.stdout.toString();
}

const records = (): Record<string, unknown>[] => {
  try {
    return readFileSync(join(root, 'kills.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};
const signalled = (out: string): string[] => out.split('\n').filter((l) => l.startsWith('kill '));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memguard-'));
  mkdirSync(join(proc(), 'pressure'), { recursive: true });
  mkdirSync(join(root, 'state'));
  writeFileSync(join(proc(), 'meminfo'), `MemTotal: ${32 * 1024 * 1024} kB\n`);
  hostPressure(0);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('the per-job cap', () => {
  test('auto is a third of the agent’s memory, at least 4 GiB, never above it', () => {
    group('a', { max: 18 * GIB });
    group('b', { max: 9 * GIB });
    group('c', { max: 3 * GIB });
    const out = run(`for g in a b c; do cap_of "$SLICE/$g"; echo "$cap"; done`);
    expect(out.trim().split('\n').map(Number)).toEqual([6 * GIB, 4 * GIB, 3 * GIB]);
    expect(run(`cap_of "$SLICE/a"; echo "$cap"`, { JOB_MEMORY: '1024' }).trim()).toBe('1024');
  });

  test('a session over it is ended as one, its processes summed; others and protected ones are left', () => {
    group(AGENT);
    // the tool call: a shell and two processes, together over 6 GiB
    addProcess({ pid: 10, sid: 10, comm: 'bash', argv: ['/bin/bash', '-c', 'bun run check'] });
    addProcess({
      pid: 11,
      sid: 10,
      gb: 4,
      argv: ['bun', 'scripts/sync.ts', '--token=hunter2'],
      env: ['A=1', 'T3CODE_THREAD_ID=thread-1'],
    });
    addProcess({ pid: 12, sid: 10, gb: 3 });
    // Claude with its own large memory, and another command
    addProcess({ pid: 20, sid: 20, comm: 'claude', gb: 8 });
    addProcess({ pid: 30, sid: 30, gb: 5 });

    const out = run('tick');
    expect(signalled(out).sort()).toEqual(['kill -TERM 10', 'kill -TERM 11', 'kill -TERM 12']);
    expect(records()).toMatchObject([
      {
        cgroup: AGENT,
        command: 'bun sync.ts',
        why: 'cap',
        limit: 6 * GIB,
        thread: 'thread-1',
      },
    ]);
    expect(Number(records()[0]?.['bytes'])).toBeGreaterThan(7 * GIB);
  });

  describe('auto, which only ends a job when memory is short', () => {
    const lint = (): void => {
      addProcess({ pid: 10, sid: 10, gb: 8 });
      addProcess({ pid: 20, sid: 20, gb: 7 });
    };
    const available = (gb: number): void => {
      writeFileSync(
        join(proc(), 'meminfo'),
        `MemTotal: ${32 * 1024 * 1024} kB\nMemAvailable: ${gb * 1024 * 1024} kB\n`,
      );
    };

    test('leaves a big job alone while there is room; a set size is a hard limit', () => {
      group(AGENT, { current: 15 * GIB });
      available(8);
      lint();
      expect(signalled(run('tick'))).toEqual([]);
      expect(signalled(run('tick', { JOB_MEMORY: String(6 * GIB) })).sort()).toEqual([
        'kill -TERM 10',
        'kill -TERM 20',
      ]);
    });

    test('ends only the biggest, then looks again', () => {
      group(AGENT);
      lint();
      const room = `printf 'anon ${8 * GIB}\n' >"$SLICE/${AGENT}/memory.stat"`;
      expect(signalled(run(`end_over; ${room}; end_over`))).toEqual(['kill -TERM 10']);
    });

    test('counts shared memory, which cannot be given back either', () => {
      group(AGENT, { current: 15 * GIB });
      lint();
      writeFileSync(join(cg(), 'memory.stat'), `anon ${15 * GIB}\nfile ${2 * GIB}\nshmem ${GIB}\n`);
      expect(signalled(run('end_over'))).toEqual(['kill -TERM 10']);
    });

    test('is short too when the slice or the host is', () => {
      group(AGENT, { current: 9 * GIB });
      lint();
      writeFileSync(join(slice(), 'memory.max'), `${20 * GIB}\n`);
      writeFileSync(join(slice(), 'memory.stat'), `anon ${15 * GIB}\n`);
      available(8);
      expect(signalled(run('end_over'))).toEqual([]);
      writeFileSync(join(slice(), 'memory.stat'), `anon ${18 * GIB}\n`);
      expect(signalled(run('end_over'))).toEqual(['kill -TERM 10']);
      writeFileSync(join(slice(), 'memory.stat'), `anon ${15 * GIB}\n`);
      available(3);
      expect(signalled(run('end_over'))).toEqual(['kill -TERM 20']);
    });
  });

  test('nothing is walked or ended while the whole cgroup is under it, or with no cap', () => {
    group(AGENT, { current: 5 * GIB });
    addProcess({ pid: 10, sid: 10, gb: 17 });
    expect(signalled(run('tick'))).toEqual([]);
    group(AGENT, { current: 17 * GIB });
    expect(signalled(run('tick', { JOB_MEMORY: '0' }))).toEqual([]);
  });

  test('what ignores SIGTERM gets SIGKILL after the wait', () => {
    group(AGENT);
    addProcess({ pid: 10, sid: 10, gb: 7 });
    const out = run('tick', { STUBBORN: '10' });
    expect(out.split('\n').filter((l) => /^(kill|nap)/.test(l))).toEqual([
      'kill -TERM 10',
      'nap 5',
      'kill -KILL 10',
      'nap 2',
    ]);
  });

  test('never ended: what runs the agent, agentlab’s programs and data stores', () => {
    group(AGENT, { current: 17 * GIB });
    const comms = [
      'supervisord',
      'dockerd',
      'containerd-shim',
      'sshd',
      't3',
      'claude',
      'codex',
      'postgres',
      'redis-server',
    ];
    for (const [i, comm] of comms.entries()) addProcess({ pid: 100 + i, sid: 100 + i, comm, gb: 7 });
    addProcess({ pid: 200, sid: 200, gb: 7, argv: ['/opt/agentlab/bun/bun', 'accounts.ts'] });
    addProcess({ pid: 201, sid: 201, comm: 'node', gb: 7, argv: ['node', '/home/agent/.bun/bin/teamclaude'] });
    expect(signalled(run('tick'))).toEqual([]);
  });

  test('a pid taken by another process between choosing and killing is not signalled', () => {
    group(AGENT);
    addProcess({ pid: 10, sid: 10, gb: 7 });
    // the process is replaced while its command is read: same pid, another start time
    const out = run(
      `
      eval "$(declare -f thread_of | sed '1s/thread_of/real_thread_of/')"
      thread_of() { real_thread_of "$1"; printf '%s' "$REUSED" >"$PROC/10/stat"; }
      tick`,
      { REUSED: stat({ pid: 10, sid: 10, start: 5 }) },
    );
    expect(signalled(out)).toEqual([]);
  });
});

describe('stalls', () => {
  test('a stalling cgroup loses its biggest job by memory, after three checks, then a cool-down covers both checks', () => {
    group(AGENT, { current: 3 * GIB, full: 60 });
    addProcess({ pid: 10, sid: 10, gb: 1 });
    addProcess({ pid: 20, sid: 20, gb: 2 });
    addProcess({ pid: 30, sid: 30, gb: 0.5 });
    hostPressure(80);
    const out = run('tick; tick; echo two; tick; echo three; tick; tick; tick; tick');
    expect(out.indexOf('kill')).toBeGreaterThan(out.indexOf('two'));
    expect(signalled(out)).toEqual(['kill -TERM 20']);
    expect(records()).toMatchObject([{ why: 'stall', limit: 0 }]);
  });

  test('a small cgroup that waits for memory another filled does not pay for it', () => {
    group(AGENT, { current: GIB, full: 60 });
    addProcess({ pid: 10, sid: 10, gb: 0.1 });
    group('docker-def456def456.scope', { current: 15 * GIB });
    addProcess({ pid: 20, sid: 20, gb: 3 }, 'docker-def456def456.scope');
    addProcess({ pid: 30, sid: 30, gb: 2 }, 'docker-def456def456.scope');
    expect(signalled(run('tick; tick; tick'))).toEqual(['kill -TERM 20']);
  });

  test('a job too small to help is never ended for a stall', () => {
    group(AGENT, { current: 3 * GIB, full: 60 });
    addProcess({ pid: 10, sid: 10, gb: 0.01 });
    expect(signalled(run('tick; tick; tick'))).toEqual([]);
  });

  test('one bad check is no stall', () => {
    group(AGENT, { current: 3 * GIB, full: 60 });
    addProcess({ pid: 10, sid: 10, gb: 1 });
    const calm = `printf 'full avg10=1.00 x\\n' >"$SLICE/${AGENT}/memory.pressure"`;
    const bad = `printf 'full avg10=60.00 x\\n' >"$SLICE/${AGENT}/memory.pressure"`;
    expect(signalled(run(`tick; tick; ${calm}; tick; ${bad}; tick; tick`))).toEqual([]);
  });

  test('a stalling host only takes from a cgroup that holds a lot of it', () => {
    // 32 GiB host: the small one holds a bigger job but under a quarter of the RAM
    group(AGENT, { current: 3 * GIB });
    addProcess({ pid: 10, sid: 10, gb: 3 });
    hostPressure(60);
    expect(signalled(run('tick; tick; tick'))).toEqual([]);
    group('agentlab-host-agent.service', { current: 9 * GIB });
    addProcess({ pid: 20, sid: 20, gb: 2 }, 'agentlab-host-agent.service');
    expect(signalled(run('tick; tick; tick'))).toEqual(['kill -TERM 20']);
    expect(records()).toMatchObject([{ why: 'host', cgroup: 'agentlab-host-agent.service' }]);
  });
});

describe('compacting on WSL', () => {
  const compactFile = (): string => join(root, 'compact_memory');
  const wsl = (): Record<string, string> => ({ COMPACT_FILE: compactFile() });
  // free blocks of order 0 to 10 per zone, as /proc/buddyinfo lists them
  const buddy = (dma32: number[], normal: number[], dma: number[] = []): void => {
    const line = (zone: string, free: number[]): string =>
      `Node 0, zone ${zone.padStart(8)} ${free.map((n) => String(n).padStart(6)).join(' ')}\n`;
    const zones = [line('DMA', dma), line('DMA32', dma32), line('Normal', normal)];
    writeFileSync(join(proc(), 'buddyinfo'), zones.join(''));
  };
  const zeros = [0, 0, 0, 0, 0, 0, 0];
  const compacted = (): boolean => existsSync(compactFile());

  test('counts the 512 KiB blocks of DMA32 and Normal, a larger block as several', () => {
    buddy([9, 9, 9, 9, 9, 9, 9, 1, 1, 1, 1], [...zeros, 2, 0, 0, 3], [...zeros, 100]);
    expect(run('free_blocks; echo "$blocks"').trim()).toBe(String(1 + 2 + 4 + 8 + 2 + 3 * 8));
  });

  test('compacts below the floor, says what it gained, and waits out the cool-down', () => {
    buddy([99999, ...zeros.slice(1), 3], [99999, ...zeros.slice(1), 2]);
    const out = run('compact_if_fragmented; wait; compact_if_fragmented; wait', wsl());
    expect(out.trim().split('\n')).toEqual(['compacted memory: 5 -> 5 free 512 KiB blocks (floor 64)']);
    expect(readFileSync(compactFile(), 'utf8')).toBe('1\n');
  });

  test('tries again once the cool-down is over', () => {
    buddy(zeros, zeros);
    const out = run('compact_if_fragmented; wait; SECONDS=$((SECONDS + 121)); compact_if_fragmented; wait', wsl());
    expect(out.trim().split('\n')).toHaveLength(2);
  });

  test('leaves memory alone with enough such blocks, off WSL, or without buddyinfo', () => {
    run('compact_if_fragmented; wait', wsl());
    buddy(zeros, [...zeros, 0, 0, 0, 8]);
    run('compact_if_fragmented; wait', wsl());
    buddy(zeros, zeros);
    run('compact_if_fragmented; wait');
    expect(compacted()).toBe(false);
  });
});

describe('a raised memory.max', () => {
  const max = (): string => readFileSync(join(cg(), 'memory.max'), 'utf8').trim();

  test('is raised for a kill that can’t finish and put back after it', () => {
    group(AGENT);
    addProcess({ pid: 10, sid: 10, gb: 7 });
    const out = run('tick', { SURVIVES: '10' });
    expect(out).toContain('raised');
    expect(out).toContain('put ');
    expect(max()).toBe(String(18 * GIB));
  });

  test('is put back by the next start, or by ExecStopPost, when the guard died in between', () => {
    group(AGENT);
    run(`lift_limit "$SLICE/${AGENT}"`);
    expect(max()).toBe(String(21 * GIB));
    run('main --restore');
    expect(max()).toBe(String(18 * GIB));
    run('main --restore'); // nothing left to do
    expect(max()).toBe(String(18 * GIB));
  });

  // one big agent: the slice allows no more than its container, and throttles below that
  const HIGH = 18 * GIB - 100 * PAGE;
  const sliceLimits = (): void => {
    group(AGENT);
    writeFileSync(join(slice(), 'memory.max'), `${18 * GIB}\n`);
    writeFileSync(join(slice(), 'memory.high'), `${HIGH}\n`);
    writeFileSync(join(cg(), 'memory.high'), 'max\n');
  };
  const read = (file: string): string => readFileSync(file, 'utf8').trim();
  const limits = (): string[] => [
    read(join(slice(), 'memory.max')),
    read(join(slice(), 'memory.high')),
    max(),
    read(join(cg(), 'memory.high')),
  ];
  const was = [String(18 * GIB), String(HIGH), String(18 * GIB), 'max'];
  const raised = [String(21 * GIB), String(HIGH + 3 * GIB), String(21 * GIB), 'max'];

  test('raises every limit in the way, the slice’s first, and puts them back the child’s first', () => {
    sliceLimits();
    const up = run(`lift_limit "$SLICE/${AGENT}"`);
    expect(limits()).toEqual(raised);
    const order = (out: string): string[] => [...out.matchAll(/slice\/(\S+)/g)].map((m) => m[1] ?? '');
    expect(order(up)).toEqual(['memory.max', 'memory.high', `${AGENT}/memory.max`]);
    expect(order(run('restore_limit'))).toEqual([`${AGENT}/memory.max`, 'memory.high', 'memory.max']);
    expect(limits()).toEqual(was);
  });

  test('interrupted after the first raise, the next start puts that one back and leaves the rest', () => {
    sliceLimits();
    run(`lift_limit "$SLICE/${AGENT}"`);
    // as if the guard had died before the later raises
    writeFileSync(join(slice(), 'memory.high'), `${HIGH}\n`);
    writeFileSync(join(cg(), 'memory.max'), `${18 * GIB}\n`);
    run('main --restore');
    expect(limits()).toEqual(was);
  });

  test('a record not yet restored is never written over', () => {
    sliceLimits();
    run(`lift_limit "$SLICE/${AGENT}"; lift_limit "$SLICE/${AGENT}"`);
    expect(limits()).toEqual(raised);
    run('main --restore');
    expect(limits()).toEqual(was);
  });

  test('a limit set anew meanwhile is left as it is, the others put back', () => {
    sliceLimits();
    run(`lift_limit "$SLICE/${AGENT}"`);
    writeFileSync(join(slice(), 'memory.high'), `${12 * GIB}\n`);
    run('main --restore');
    expect(limits()).toEqual(was.with(1, String(12 * GIB)));
  });
});

test('the chat id is taken in any of T3’s shapes, and nothing that could break the record', () => {
  const ids = [
    `thread:delegated-task:command%3Amcp%3A${'0'.repeat(32)}%3Adelegate-task%3Afix.the_thing`,
    `mcp:launch:${'a1'.repeat(32)}`,
    `thread:provider:${'x'.repeat(350)}`,
  ];
  const bad = ['a"b', 'a b', 'a\\b', '-flag', 'x'.repeat(601)];
  const all = [...ids, ...bad];
  for (const [i, id] of all.entries()) addProcess({ pid: 10 + i, sid: 10 + i, env: [`T3CODE_THREAD_ID=${id}`] });
  const out = run(`for p in ${all.map((_, i) => 10 + i).join(' ')}; do thread_of $p; echo "[$thread]"; done`);
  expect(out.trim().split('\n')).toEqual([...ids.map((id) => `[${id}]`), ...bad.map(() => '[]')]);
});

test('the recorded command names the program and script or task, never other arguments', () => {
  const cases: [string[], string][] = [
    [['/usr/bin/python3', '-I', '/tmp/before.py', 'sk-secret'], 'python3 before.py'],
    [['bun', 'run', 'check', '--', 'hunter2'], 'bun run check'],
    [['bun', 'run', 'lint:i18n'], 'bun run lint:i18n'],
    [['bash', '-c', 'curl -H "Authorization: x" example.com'], 'bash'],
    [['mysql', '-psecret', 'login', 'hunter2'], 'mysql'],
    [['node /x/"quoted"\\', 'a'], 'node'],
  ];
  for (const [i, [argv]] of cases.entries()) addProcess({ pid: 10 + i, sid: 10 + i, argv });
  const out = run(`for p in ${cases.map((_, i) => 10 + i).join(' ')}; do command_of $p; echo "$command"; done`);
  expect(out.trim().split('\n')).toEqual(cases.map(([, want]) => want));
});
