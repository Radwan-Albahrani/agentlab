// Ported from cli/tests/test_cli.py: Init, ConfigEdit, RemoveNetwork and HostsFile.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as deploy from '#agentctl/src/features/stacks/utils/deploy.ts';
import * as hostsfile from '#agentctl/src/features/network/utils/hostsfile.ts';
import * as init from '#agentctl/src/features/setup/utils/init.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { Failed, LAUNCHER, Needs, OUT, Plan } from '#agentctl/src/utils/util.ts';
import { BASE, EXAMPLE, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';

const IS_ROOT = process.getuid?.() === 0;

afterEach(() => {
  mock.restore();
  quiet();
});

async function failure(fn: () => unknown): Promise<Failed> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof Failed) return error;
    throw error;
  }
  throw new Error('it did not fail');
}

describe('Init', () => {
  let tmp: string;
  let done: () => void;
  let etc: string;
  let bin: string;
  let groups: Record<string, init.Group>;
  let ran: string[][];

  beforeEach(() => {
    [tmp, done] = tempDir();
    etc = `${tmp}/etc/agentlab/cluster.toml`;
    bin = `${tmp}/bin`;
    groups = {};
    ran = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      ran.push(cmd);
      if (cmd[0] === 'groupadd') groups[cmd.at(-1) ?? ''] = { gid: 1234, members: [] };
      if (cmd[0] === 'usermod') groups[cmd[2] ?? '']?.members.push(cmd[3] ?? '');
      return [0, ''];
    });
    quiet();
  });
  afterEach(() => {
    done();
  });

  const runInit = (): Promise<init.InitResult> =>
    init.init(etc, { binDir: bin, user: 'sam', get: (name) => groups[name] ?? null });

  test.skipIf(!IS_ROOT)('the first run links, makes the group and starts the config', async () => {
    const result = await runInit();
    expect(readlinkSync(`${bin}/agentctl`)).toBe(LAUNCHER);
    expect(ran).toContainEqual(['groupadd', '--system', 'agentlab']);
    expect(ran).toContainEqual(['usermod', '-aG', 'agentlab', 'sam']);
    expect(readFileSync(etc, 'utf8')).toBe(readFileSync(EXAMPLE, 'utf8'));
    expect(statSync(etc).mode & 0o777).toBe(0o640);
    expect(result.next[0]).toContain('newgrp');
  });

  test.skipIf(!IS_ROOT)('a rerun changes nothing and never overwrites the config', async () => {
    await runInit();
    writeFileSync(etc, '# mine\n');
    const g = groups['agentlab'];
    if (g) g.gid = statSync(etc).gid;
    ran.length = 0;
    quiet();
    const result = await runInit();
    expect(ran).toEqual([]);
    expect(OUT.changes).toEqual([]);
    expect(readFileSync(etc, 'utf8')).toBe('# mine\n');
    expect(result.next[0]).not.toContain('newgrp');
  });

  test.skipIf(!IS_ROOT)('a config placed before init gets the group but keeps its content', async () => {
    mkdirSync(dirname(etc), { recursive: true });
    writeFileSync(etc, '# placed by hand\n');
    chmodSync(etc, 0o600);
    await runInit();
    expect(statSync(etc).mode & 0o777).toBe(0o640);
    expect([statSync(etc).uid, statSync(etc).gid]).toEqual([0, 1234]);
    expect(readFileSync(etc, 'utf8')).toBe('# placed by hand\n');
  });

  test('it refuses to replace a real file on PATH', async () => {
    mkdirSync(bin);
    writeFileSync(`${bin}/agentctl`, 'something else');
    await failure(runInit);
  });
});

describe('ConfigEdit', () => {
  let tmp: string;
  let done: () => void;
  let path: string;
  let good: string;

  beforeEach(() => {
    [tmp, done] = tempDir();
    path = `${tmp}/cluster.toml`;
    good = BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`);
    writeFileSync(path, good);
    quiet();
  });
  afterEach(() => {
    done();
  });

  // The editor writes `text` into the file it was given.
  const edit = (text: string): init.EditResult =>
    init.edit(path, {
      editor: 'nano',
      isatty: true,
      runner: (cmd) => {
        writeFileSync(cmd.at(-1) ?? '', text);
        return [0, ''];
      },
    });

  test('a valid edit is checked', () => {
    expect(edit(good).agents).toBe(2);
  });

  test('an invalid edit fails with the error', async () => {
    expect((await failure(() => edit(`${good}\n[mystery]\n`))).message).toContain('unknown section [mystery]');
  });

  test('it needs a terminal', async () => {
    expect(await failure(() => init.edit(path, { isatty: false }))).toBeInstanceOf(Needs);
  });
});

describe('RemoveNetwork', () => {
  test('it retries while a stack deleted in the background is still attached', async () => {
    const answers: [number, string][] = [
      [1, 'has active endpoints'],
      [0, ''],
    ];
    const rms: string[][] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd.slice(0, 3).join(' ') === 'docker network inspect')
        return [0, JSON.stringify([{ Containers: { abc: {} } }])];
      if (cmd.slice(0, 3).join(' ') === 'docker network rm') {
        rms.push(cmd);
        return answers.shift() ?? [0, ''];
      }
      return [0, ''];
    });
    await deploy.disconnectAndRemove('agentlab-x', 20, () => Promise.resolve());
    expect(rms).toHaveLength(2);
  });
});

describe('ConfigKeeping', () => {
  test('an edit of cluster.toml keeps its mode and group, so the agentlab group still reads it', () => {
    const [tmp, done] = tempDir();
    try {
      const path = join(tmp, 'cluster.toml');
      writeFileSync(path, '[cluster]\n');
      chmodSync(path, 0o640);
      const before = statSync(path);
      expect(util.editKeeping(path, '[cluster]\nname = "x"\n')).toBe(true);
      expect(util.editKeeping(path, '[cluster]\nname = "x"\n')).toBe(false);
      const after = statSync(path);
      expect([after.mode & 0o7777, after.uid, after.gid]).toEqual([0o640, before.uid, before.gid]);
      expect(after.ino).not.toBe(before.ino); // written atomically, never in place
    } finally {
      done();
    }
  });
});

describe('HostsFile', () => {
  test('the block is added, replaced and removed, keeping everything else', async () => {
    const [tmp, done] = tempDir();
    try {
      const path = join(tmp, 'hosts');
      writeFileSync(path, '127.0.0.1 localhost\n::1 localhost');
      const names = ['agents.example.com', 'agents-hub.example.com'];
      quiet();
      await hostsfile.ensure(names, new Plan(false), path);
      await hostsfile.ensure(names, new Plan(false), path);
      const text = readFileSync(path, 'utf8');
      expect(text).toStartWith('127.0.0.1 localhost\n::1 localhost\n');
      expect(text.split(hostsfile.BEGIN)).toHaveLength(2);
      expect(text).toContain('127.0.0.1 agents-hub.example.com\n');
      await hostsfile.ensure([], new Plan(false), path);
      expect(readFileSync(path, 'utf8')).toBe('127.0.0.1 localhost\n::1 localhost\n');
    } finally {
      done();
    }
  });
});
