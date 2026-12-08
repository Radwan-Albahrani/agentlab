// Ported from cli/tests/test_template.py: merging the companion template into an agent's checkout.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { replaceFile } from '@agentlab/platform/files/safe';
import * as apply from '#agentctl/src/apply.ts';
import type { Cluster } from '#agentctl/src/config.ts';
import * as deploy from '#agentctl/src/deploy.ts';
import * as render from '#agentctl/src/render.ts';
import * as template from '#agentctl/src/template.ts';
import * as util from '#agentctl/src/util.ts';
import { AGENT_UID, OUT, Plan } from '#agentctl/src/util.ts';
import { companion, quiet, resolve, tempDir } from '../../support/helpers.ts';

const ME = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const SAVED = { ...template.host };
// the template's package.json one dependency per line, so each is its own hunk in a merge
const DEPS_OLD = '{"dependencies": {\n"@slack/bolt": "4.4.0",\n"zod": "4.1.0",\n"jose": "6.0.0"}}\n';
const DEPS_NEW = '{"dependencies": {\n"@slack/bolt": "4.5.0",\n"zod": "4.2.1",\n"jose": "6.1.0"}}\n';

function sh(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(['git', '-C', cwd, ...ME, ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function treeBytes(folder: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name !== '.git') walk(p);
      } else {
        out[relative(folder, p)] = readFileSync(p, 'base64');
      }
    }
  };
  walk(folder);
  return out;
}

beforeEach(() => {
  template.host.inside = () => null; // no agent container: the host's git
});

afterEach(() => {
  mock.restore();
  Object.assign(template.host, SAVED);
  quiet();
});

describe('Template', () => {
  let tmp: string;
  let done: () => void;
  let src: string;
  let co: string;
  let cfg: Cluster;
  let restarts: string[];
  let comesUpAs: string;
  let asked: [string, string][];
  let agentRunning: boolean;
  let now: number;

  beforeEach(() => {
    [tmp, done] = tempDir();
    src = `${tmp}/companion`;
    write(`${src}/package.json`, DEPS_OLD);
    write(`${src}/src/main.ts`, 'console.log("hello");\n');
    cfg = resolve(undefined, { cluster__data: `${tmp}/data` });
    const sara = cfg.agents[0];
    if (!sara) throw new Error('no agent');
    sara.path = `${tmp}/agents/sara`;
    cfg.agents = [sara];
    const helper = companion('helper');
    cfg.companions = [helper];
    co = `${tmp}/agents/sara/workspace/companions/helper`;
    mkdirSync(`${cfg.data}/companions/helper`, { recursive: true });
    seed();
    restarts = [];
    comesUpAs = 'running';
    asked = [];
    agentRunning = true;
    now = 1_000_000;
    template.host.writeTemplate = (dst) => {
      cpSync(src, dst, { recursive: true });
    };
    template.host.version = () => 'test';
    template.host.restart = (_cfg, comp) => {
      restarts.push(sh(co, 'rev-parse', 'HEAD'));
      const state = restarts.length === 1 ? comesUpAs : 'running';
      write(
        `${tmp}/agents/sara/workspace/.companion/${comp.name}/status.json`,
        JSON.stringify({ state, updated: now + 1, error: state === 'failed' ? 'boom' : '' }),
      );
      return true;
    };
    template.host.askAgent = (_cfg, comp, files) => {
      if (agentRunning) asked.push([comp.name, files]);
      return Promise.resolve(agentRunning);
    };
    spyOn(util.clock, 'now').mockImplementation(() => now);
    spyOn(util.clock, 'sleep').mockImplementation((s) => {
      now += s;
      return Promise.resolve();
    });
  });

  afterEach(() => {
    done();
  });

  function seed(branch = true): void {
    cpSync(src, co, { recursive: true });
    sh(co, 'init', '-q', '-b', 'main');
    sh(co, 'add', '-A');
    sh(co, 'commit', '-q', '-m', 'from agentlab seed');
    if (branch) sh(co, 'branch', 'template');
  }

  function agentCommits(path: string, text: string, message: string): void {
    write(`${co}/${path}`, text);
    sh(co, 'commit', '-q', '-am', message);
  }

  async function runUpdate(): Promise<template.Result> {
    const r = (await template.updateAll(cfg, new Plan(false)))['helper'];
    if (!r) throw new Error('no result for helper');
    return r;
  }

  test('a Python checkout takes the TypeScript template whole, and its own changes go to its agent to port', async () => {
    rmSync(co, { recursive: true, force: true });
    write(`${co}/bot/prompts.py`, 'TOOL_CHOICE = 1\n');
    write(`${co}/README.md`, 'the Python companion\n');
    sh(co, 'init', '-q', '-b', 'main');
    sh(co, 'add', '-A');
    sh(co, 'commit', '-q', '-m', 'from agentlab seed');
    sh(co, 'branch', 'template');
    agentCommits('bot/prompts.py', 'TOOL_CHOICE = 1\nTREEMAP = 2\n', 'feat: the owner prompt');
    const own = sh(co, 'rev-parse', 'HEAD');
    const r = await runUpdate();
    expect(r.result).toBe('merged');
    expect(r.detail).toContain('moved to TypeScript');
    expect(r.python_changes).toMatch(/^[0-9a-f]{7}\.\.[0-9a-f]{7}$/);
    expect(treeBytes(co)).toEqual(treeBytes(src));
    expect(sh(co, 'status', '--porcelain')).toBe('');
    // a merge: the owner's Python commit stays in the history, for the agent to port from
    expect(sh(co, 'rev-parse', 'HEAD^1')).toBe(own);
    expect(asked).toEqual([['helper', 'bot/prompts.py']]);
    expect(restarts).toHaveLength(1);
    expect((await runUpdate()).result).toBe('up-to-date');
  });

  test("with its agent running, git runs in the agent's container on the paths it mounts", async () => {
    const workspace = `${tmp}/agents/sara/workspace`;
    const map = template.mountMap([
      { Source: `${tmp}/agents/sara/home`, Destination: '/home/agent' },
      { Source: workspace, Destination: '/workspace' },
    ]);
    template.host.inside = () => ({ container: 'agent-c1', map });
    const real = util.run;
    const back = (v: string): string => (v.startsWith('/workspace') ? workspace + v.slice('/workspace'.length) : v);
    const execs: string[][] = [];
    // the fake container: its git is the host's here, run on the paths the container's map points back to
    spyOn(util, 'run').mockImplementation((cmd, opts) => {
      if (cmd[0] !== 'docker' || cmd[1] !== 'exec') return real(cmd, opts);
      execs.push(cmd);
      const env: Record<string, string> = {};
      let i = 4;
      for (; cmd[i] === '-e'; i += 2) {
        const [k = '', ...v] = (cmd[i + 1] ?? '').split('=');
        env[k] = back(v.join('='));
      }
      expect(cmd.slice(2, 4)).toEqual(['-u', `${lstatSync(co).uid}:${lstatSync(co).uid}`]);
      expect(cmd[i]).toBe('agent-c1');
      return real(cmd.slice(i + 1).map(back), { ...opts, env: { ...process.env, ...env } });
    });
    agentCommits('src/main.ts', 'console.log("hello from sara");\n', 'feat: greet');
    write(`${src}/package.json`, DEPS_NEW);
    expect((await template.updateAll(cfg, new Plan(true)))['helper']?.result).toBe('would-update');
    const r = await runUpdate();
    expect(r.result).toBe('merged');
    expect(readFileSync(`${co}/package.json`, 'utf8')).toContain('"@slack/bolt": "4.5.0"');
    expect(readFileSync(`${co}/src/main.ts`, 'utf8')).toBe('console.log("hello from sara");\n');
    expect(execs.length).toBeGreaterThan(0);
    for (const cmd of execs)
      expect(cmd.slice(cmd.indexOf('-C'), cmd.indexOf('-C') + 2)).toEqual(['-C', '/workspace/companions/helper']);
    // the template copy and index lived under the checkout's .git, which the container mounts, and are gone
    expect(readdirSync(`${co}/.git`).filter((n) => n.startsWith('agentlab-'))).toEqual([]);
    expect(sh(co, 'status', '--porcelain')).toBe('');
  });

  test("a checkout the host's git is too old for is skipped and says why", async () => {
    sh(co, 'config', 'extensions.agentlabnewer', 'true');
    sh(co, 'config', 'core.repositoryformatversion', '1'); // as the agent's newer git leaves it (relativeWorktrees)
    write(`${src}/package.json`, DEPS_NEW);
    const r = await runUpdate();
    expect(r.result).toBe('skipped');
    expect(r.detail).toContain("this host's git is too old for the checkout");
    expect(r.detail).toContain('agentlabnewer');
    expect(restarts).toEqual([]);
  });

  test('up to date is a no-op', async () => {
    const before = sh(co, 'rev-parse', 'HEAD');
    expect((await runUpdate()).result).toBe('up-to-date');
    expect(sh(co, 'rev-parse', 'HEAD')).toBe(before);
    expect(restarts).toEqual([]);
  });

  test("a clean merge keeps the agent's work and restarts", async () => {
    agentCommits('src/main.ts', 'console.log("hello from sara");\n', 'feat: greet');
    write(`${src}/package.json`, DEPS_NEW);
    const r = await runUpdate();
    expect(r.result).toBe('merged');
    expect(r.detail).toContain('restarted and running');
    expect(readFileSync(`${co}/src/main.ts`, 'utf8')).toBe('console.log("hello from sara");\n');
    expect(readFileSync(`${co}/package.json`, 'utf8')).toContain('"@slack/bolt": "4.5.0"');
    const [subject = '', author, parents = ''] = sh(co, 'log', '-1', '--format=%s%n%an%n%P').split('\n');
    expect(subject).toStartWith('chore: merge agentlab template ');
    expect(author).toBe('agentlab');
    expect(parents.split(' ')).toHaveLength(2);
    expect(restarts).toHaveLength(1);
    expect((await runUpdate()).result).toBe('up-to-date');
  });

  test("an agent's change identical to the template merges cleanly", async () => {
    agentCommits('package.json', DEPS_OLD.replace('"zod": "4.1.0"', '"zod": "4.2.1"'), 'fix: zod');
    write(`${src}/package.json`, DEPS_NEW);
    const r = await runUpdate();
    expect(r.result).toBe('merged');
    expect(readFileSync(`${co}/package.json`, 'utf8')).toBe(DEPS_NEW);
  });

  test('a file with one shared and one own change still needs a person', async () => {
    agentCommits(
      'package.json',
      DEPS_OLD.replace('"zod": "4.1.0"', '"zod": "4.2.1"').replace('"jose": "6.0.0"', '"jose": "99"'),
      'fix: mine',
    );
    write(`${src}/package.json`, DEPS_NEW);
    const head = sh(co, 'rev-parse', 'HEAD');
    expect((await runUpdate()).result).toBe('conflict');
    expect(sh(co, 'rev-parse', 'HEAD')).toBe(head);
    expect(sh(co, 'status', '--porcelain')).toBe('');
  });

  test('a conflict is aborted and leaves the checkout byte-identical', async () => {
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    write(`${src}/src/main.ts`, 'console.log("theirs");\n');
    const head = sh(co, 'rev-parse', 'HEAD');
    const files = treeBytes(co);
    const r = await runUpdate();
    expect(r.result).toBe('conflict');
    expect(r.detail).toContain('src/main.ts');
    expect(sh(co, 'rev-parse', 'HEAD')).toBe(head);
    expect(treeBytes(co)).toEqual(files);
    expect(sh(co, 'status', '--porcelain')).toBe('');
    expect(restarts).toEqual([]);
    expect(sh(co, 'log', '-1', '--format=%s', 'template')).toContain('agentlab template test');
  });

  test('a conflict is handed to the agent once per template version', async () => {
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    write(`${src}/src/main.ts`, 'console.log("theirs");\n');
    const r = await runUpdate();
    expect(asked).toEqual([['helper', 'src/main.ts']]);
    expect(r.detail).toContain('its agent was asked to merge it (sara)');
    expect(r).not.toHaveProperty('files');
    await runUpdate();
    expect(asked).toHaveLength(1);
    write(`${src}/src/main.ts`, 'console.log("theirs, again");\n');
    await runUpdate();
    expect(asked).toHaveLength(2);
  });

  test('an agent that is down is asked on a later update', async () => {
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    write(`${src}/src/main.ts`, 'console.log("theirs");\n');
    agentRunning = false;
    expect((await runUpdate()).detail).not.toContain('asked');
    agentRunning = true;
    await runUpdate();
    expect(asked).toHaveLength(1);
  });

  test('uncommitted work is left alone', async () => {
    write(`${co}/src/main.ts`, 'console.log("half done");\n');
    write(`${src}/package.json`, DEPS_NEW);
    const r = await runUpdate();
    expect(r.result).toBe('skipped');
    expect(r.detail).toContain('uncommitted');
    expect(readFileSync(`${co}/src/main.ts`, 'utf8')).toBe('console.log("half done");\n');
    sh(co, 'commit', '-q', '-am', 'feat: done');
    expect((await runUpdate()).result).toBe('merged');
  });

  test('a companion that fails to start gets exactly that merge undone', async () => {
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    const mine = sh(co, 'rev-parse', 'HEAD');
    write(`${src}/package.json`, '{"dependencies": {"broken": "0"}}\n');
    comesUpAs = 'failed';
    const r = await runUpdate();
    expect(r.result).toBe('reverted');
    expect(r.detail).toContain('boom');
    expect(sh(co, 'rev-parse', 'HEAD')).toBe(mine);
    expect(restarts).toHaveLength(2);
  });

  test('a checkout from before the template branch gets one at the seed', async () => {
    util.run(['rm', '-rf', co]);
    seed(false);
    const seedCommit = sh(co, 'rev-list', '--max-parents=0', 'HEAD');
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    write(`${src}/package.json`, DEPS_NEW);
    expect((await runUpdate()).result).toBe('merged');
    expect(sh(co, 'rev-parse', 'template^')).toBe(seedCommit);
  });

  test('a dry run reports without writing', async () => {
    write(`${src}/package.json`, '{}\n');
    const refs = sh(co, 'for-each-ref');
    const objects = sh(co, 'count-objects', '-v');
    const r = (await template.updateAll(cfg, new Plan(true)))['helper'];
    expect(r?.result).toBe('would-update');
    expect(sh(co, 'for-each-ref')).toBe(refs);
    expect(sh(co, 'count-objects', '-v')).toBe(objects);
    expect(existsSync(template.statePath(cfg))).toBe(false);
  });

  test('results are recorded for status and the hub', async () => {
    write(`${src}/src/main.ts`, 'console.log("theirs");\n');
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    await runUpdate();
    const mirror = `${cfg.data}/companions/helper/template.json`;
    for (const path of [template.statePath(cfg), mirror]) {
      const raw = readFileSync(path, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      expect(raw).toBe(JSON.stringify(parsed, null, 2));
    }
    const state = JSON.parse(readFileSync(template.statePath(cfg), 'utf8')) as Record<string, template.Result>;
    expect(state['helper']?.result).toBe('conflict');
    expect((JSON.parse(readFileSync(mirror, 'utf8')) as template.Result).result).toBe('conflict');
    if (process.getuid?.() === 0) expect(statSync(mirror).uid).toBe(AGENT_UID);
    expect(template.summary(cfg).some((line) => line.startsWith('helper: template conflict'))).toBe(true);
  });

  test('template.json is never written through a symlink', async () => {
    // the companion's data folder is the agent's to change: root never follows a link planted there
    const elsewhere = `${tmp}/elsewhere`;
    replaceFile(`${cfg.data}/companions/helper`, elsewhere);
    symlinkSync(elsewhere, `${cfg.data}/companions/helper`);
    await runUpdate();
    expect(existsSync(`${elsewhere}/template.json`)).toBe(false);
  });

  test('a checkout reached through a link higher up is refused', async () => {
    const companions = `${tmp}/agents/sara/workspace/companions`;
    replaceFile(companions, `${tmp}/elsewhere`);
    symlinkSync(`${tmp}/elsewhere`, companions);
    const r = await runUpdate();
    expect(r.result).toBe('skipped');
    expect(r.detail).toContain('not a plain folder');
  });

  test("a scratch folder in the checkout's .git is written and removed through its open folder", () => {
    const outside = `${tmp}/outside`;
    write(`${outside}/keep`, 'keep');
    const map = template.mountMap([{ Source: `${tmp}/agents/sara/workspace`, Destination: '/workspace' }]);
    const checkout = new template.Checkout(co, { container: 'agent-c1', map }, `${tmp}/agents/sara`);
    const scratch = checkout.scratch('agentlab-test-');
    expect(dirname(scratch.path)).toBe(`${co}/.git`);
    write(join(scratch.here, 'tree', 'a'), 'x');
    expect(readFileSync(join(scratch.path, 'tree', 'a'), 'utf8')).toBe('x');
    symlinkSync(outside, join(scratch.here, 'out'));
    scratch.own();
    scratch.drop();
    expect(readdirSync(`${co}/.git`).filter((n) => n.startsWith('agentlab-'))).toEqual([]);
    expect(readFileSync(`${outside}/keep`, 'utf8')).toBe('keep');
  });

  test('a scratch folder the agent swaps for a link before the template is written sends nothing outside', () => {
    const outside = `${tmp}/outside`;
    mkdirSync(outside);
    const map = template.mountMap([{ Source: `${tmp}/agents/sara/workspace`, Destination: '/workspace' }]);
    const checkout = new template.Checkout(co, { container: 'agent-c1', map }, `${tmp}/agents/sara`);
    const write = template.host.writeTemplate;
    template.host.writeTemplate = (dst) => {
      // the agent owns .git: it removes the fresh folder and plants a link by its name
      const name = readdirSync(`${co}/.git`).find((n) => n.startsWith('agentlab-template-')) ?? '';
      rmdirSync(`${co}/.git/${name}`);
      symlinkSync(outside, `${co}/.git/${name}`);
      write(dst);
    };
    expect(() => checkout.snapshotTree()).toThrow();
    expect(readdirSync(outside)).toEqual([]);
  });

  test('a symlinked checkout is refused', async () => {
    const real = `${tmp}/elsewhere`;
    replaceFile(co, real);
    symlinkSync(real, co);
    const r = await runUpdate();
    expect(r.result).toBe('skipped');
    expect(r.detail).toContain('not a plain folder');
  });
});

describe('Reachable', () => {
  // people's folders sit under a root-only (700) data folder, so the checkout's owner can't walk to it
  let tmp: string;
  let done: () => void;
  let calls: string[][];

  beforeEach(() => {
    [tmp, done] = tempDir();
    calls = [];
    template.host.views = `${tmp}/views`;
    spyOn(util, 'isRoot').mockReturnValue(true);
  });

  afterEach(() => {
    done();
  });

  function fake(reaches: boolean): void {
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd);
      return [cmd[0] === 'setpriv' && !reaches ? 1 : 0, ''];
    });
  }

  test('an owner who can reach the checkout uses it as it is', async () => {
    fake(true);
    expect(await template.reachable('/srv/x/checkout', 1000, (where) => Promise.resolve(where))).toBe(
      '/srv/x/checkout',
    );
    expect(calls.map((c) => c[0])).toEqual(['setpriv']);
    // root's own checkout: nothing to do
    expect(await template.reachable('/srv/x/checkout', 0, (where) => Promise.resolve(where))).toBe('/srv/x/checkout');
  });

  test('an owner who cannot gets a bind mount for the update, and it goes after', async () => {
    fake(false);
    const checkout = `${tmp}/people/p/a/workspace/companions/digest`;
    mkdirSync(checkout, { recursive: true });
    let where = '';
    let error: unknown;
    try {
      await template.reachable(checkout, 1000, (w) => {
        where = w;
        expect(w).toStartWith(`${tmp}/views/checkout-`);
        expect(lstatSync(w).mode & 0o777).toBe(0o755);
        throw new Error('the update failed'); // the view still goes
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    // the checkout as opened, by its fd: a part swapped for a link since can't change what is mounted
    expect(calls[1]).toEqual(['mount', '--bind', expect.stringMatching(/^\/proc\/\d+\/fd\/\d+$/), where]);
    expect(calls[2]).toEqual(['umount', '--lazy', where]);
    expect(existsSync(where)).toBe(false);
  });

  test('a checkout reached through a link is never mounted', async () => {
    fake(false);
    mkdirSync(`${tmp}/elsewhere/digest`, { recursive: true });
    mkdirSync(`${tmp}/people/p/a/workspace`, { recursive: true });
    symlinkSync(`${tmp}/elsewhere`, `${tmp}/people/p/a/workspace/companions`);
    const checkout = `${tmp}/people/p/a/workspace/companions/digest`;
    let error: unknown;
    try {
      await template.reachable(checkout, 1000, (w) => Promise.resolve(w), `${tmp}/people/p/a`);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect(calls.some((c) => c[0] === 'mount')).toBe(false);
  });

  test('the update runs git in the view, as the checkout owner', () => {
    const co = `${tmp}/co`;
    const view = `${tmp}/view`;
    for (const p of [co, view]) mkdirSync(`${p}/.git`, { recursive: true });
    const seen: [string, number][] = [];
    spyOn(template, 'reachable').mockImplementation(((
      path: string,
      uid: number,
      fn: (w: string) => Promise<unknown>,
    ) => {
      seen.push([path, uid]);
      return fn(view);
    }) as typeof template.reachable);
    spyOn(render, 'companionCheckout').mockReturnValue(co);
    const gits: string[][] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd.includes('git')) gits.push(cmd);
      throw new util.Failed('stop here');
    });
    const cfg = resolve(undefined, { cluster__data: tmp });
    for (const a of cfg.agents) a.path = tmp; // the checkout is below its agent's folder
    expect(template.updateOne(cfg, companion('digest'))).rejects.toThrow('stop here');
    expect(seen).toEqual([[co, lstatSync(co).uid]]);
    expect(gits.length).toBeGreaterThan(0);
    for (const cmd of gits) expect(cmd.slice(cmd.indexOf('-C'), cmd.indexOf('-C') + 2)).toEqual(['-C', view]);
  });
});

describe('MountMap', () => {
  test("a host path reads as the container's through the deepest bind holding it", () => {
    const map = template.mountMap([
      { Source: '/opt/agents/sara/workspace/', Destination: '/workspace' },
      { Source: '/opt/agents/sara/workspace/companions/helper', Destination: '/helper' },
      { Type: 'volume', Name: 'x' },
    ]);
    expect(map('/opt/agents/sara/workspace/companions/leafy/.git')).toBe('/workspace/companions/leafy/.git');
    expect(map('/opt/agents/sara/workspace/companions/helper/src')).toBe('/helper/src');
    expect(map('/opt/agents/sara/workspace')).toBe('/workspace');
    expect(map('/opt/agents/sara/workspacex')).toBeNull();
    expect(template.mountMap('not mounts')('/opt')).toBeNull();
  });
});

describe('AskAgent', () => {
  test('the merge chat starts in the checkout, made a project', async () => {
    const calls: string[][] = [];
    const inputs: (string | undefined)[] = [];
    const settings = JSON.stringify({ defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' } });
    spyOn(deploy, 'containers').mockReturnValue(['c1']);
    spyOn(util, 'run').mockImplementation((cmd, opts) => {
      calls.push(cmd);
      inputs.push(opts?.input);
      return [0, (cmd.at(-1) ?? '').includes('cat') ? settings : '{}'];
    });
    expect(await template.askAgent(resolve(), companion('leafy'), 'src/prompts.ts')).toBe(true);
    const [add = []] = calls;
    const at3 = calls.findIndex((c) => c.includes('start'));
    const start = calls[at3] ?? [];
    // the commands agentctl ran itself before @agentlab/t3 did: the same docker exec, flags and project
    const docker = ['docker', 'exec', '-i', '-u', 'agent', '-w', '/workspace/companions/leafy', 'c1', 't3'];
    expect(add).toEqual([...docker, 'project', 'add', '--title', 'leafy companion', '/workspace/companions/leafy']);
    expect(start).toEqual([
      ...docker,
      'thread',
      'start',
      '--json',
      '--title',
      'Merge the leafy template update',
      '--provider',
      'claudeAgent',
      '--model',
      'claude-opus-5-5',
      '/workspace/companions/leafy',
      '-',
    ]);
    // the new project has no default model: the agent's own default is named (above), or T3 refuses the chat
    expect(inputs[at3]).toBe(template.mergeAsk('leafy', 'src/prompts.ts'));
  });

  test("T3 refusing the chat is a warning in T3's words, and nobody counts as asked", async () => {
    quiet();
    const settings = JSON.stringify({ defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' } });
    spyOn(deploy, 'containers').mockReturnValue(['c1']);
    spyOn(util, 'run').mockImplementation((cmd) => {
      if ((cmd.at(-1) ?? '').includes('cat')) return [0, settings];
      return cmd.includes('start') ? [1, JSON.stringify({ error: 'provider is disabled' })] : [0, '{}'];
    });
    expect(await template.askAgent(resolve(), companion('leafy'), 'src/prompts.ts')).toBe(false);
    expect(OUT.warnings[0]).toEndWith('(on claudeAgent claude-opus-5-5): start a chat: provider is disabled');
  });

  test('without a T3 default the chat names the best Claude model the T3 has, never the project default', async () => {
    const calls: string[][] = [];
    const files: Record<string, string> = {
      'settings.json': JSON.stringify({ providerInstances: { codex: { driver: 'codex', enabled: true } } }),
      'model-manifest.json': JSON.stringify({ manifest: MANIFEST }),
    };
    spyOn(deploy, 'containers').mockReturnValue(['c1']);
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd);
      const read = Object.keys(files).find((f) => (cmd.at(-1) ?? '').includes(`cat "$HOME/.t3/userdata/${f}"`));
      return read ? [0, files[read] ?? ''] : [0, '{}'];
    });
    expect(await template.askAgent(resolve(), companion('pepper'), 'src/prompts.ts')).toBe(true);
    const start = calls.find((c) => c.includes('start')) ?? [];
    const at = start.indexOf('--provider');
    expect(start.slice(at, at + 4)).toEqual(['--provider', 'claudeAgent', '--model', 'claude-opus-5-5']);
  });

  test('a T3 with no provider it can name starts no chat, and the warning says what to turn on', async () => {
    quiet();
    const calls: string[][] = [];
    spyOn(deploy, 'containers').mockReturnValue(['c1']);
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd);
      return (cmd.at(-1) ?? '').includes('cat') ? [1, 'no such file'] : [0, '{}'];
    });
    expect(await template.askAgent(resolve(), companion('pepper'), 'src/prompts.ts')).toBe(false);
    expect(calls.some((c) => c.includes('start'))).toBe(false);
    expect(OUT.warnings[0]).toContain('no enabled provider');
  });
});

const MANIFEST = {
  currentModels: { codex: ['gpt-6-astra', 'gpt-6-luna'], claudeAgent: ['claude-fable-5-2', 'claude-opus-5-5'] },
  providers: {
    codex: { models: [{ slug: 'gpt-6-astra', status: 'current' }] },
    claudeAgent: { defaults: { chat: 'claude-opus-5-5' }, models: [{ slug: 'claude-opus-5-5', status: 'current' }] },
  },
};

describe('ChooseModel', () => {
  const manifest = { manifest: MANIFEST };

  test("the agent's own T3 default wins while its provider is on", () => {
    const settings = { defaultModelSelection: { instanceId: 'codex', model: 'gpt-6-luna' } };
    expect(template.chooseModel(settings, manifest)).toEqual(['codex', 'gpt-6-luna']);
  });

  test("a default on a provider that is turned off is passed over for Claude's chat model", () => {
    const settings = {
      defaultModelSelection: { instanceId: 'codex', model: 'gpt-6-luna' },
      providerInstances: { codex: { driver: 'codex', enabled: false } },
    };
    expect(template.chooseModel(settings, manifest)).toEqual(['claudeAgent', 'claude-opus-5-5']);
  });

  test('a Claude instance of its own counts as Claude; without the chat default the first current model', () => {
    const settings = {
      providerInstances: { claudeAgent: { enabled: false }, work: { driver: 'claudeAgent', enabled: true } },
    };
    const bare = { manifest: { ...MANIFEST, providers: {} } };
    expect(template.chooseModel(settings, bare)).toEqual(['work', 'claude-fable-5-2']);
  });

  test('Claude off: any enabled provider with a model; none at all: null', () => {
    const off = { providerInstances: { claudeAgent: { enabled: false } } };
    expect(template.chooseModel(off, manifest)).toEqual(['codex', 'gpt-6-astra']);
    expect(
      template.chooseModel(
        { providerInstances: { claudeAgent: { enabled: false }, codex: { enabled: false } } },
        manifest,
      ),
    ).toBeNull();
    expect(template.chooseModel({}, {})).toBeNull();
  });
});

describe('Seed', () => {
  test('a seeded checkout gets what the template update gets', () => {
    const [tmp, done] = tempDir();
    try {
      const cfg = resolve(undefined, { cluster__data: tmp });
      const sara = cfg.agents[0];
      if (!sara) throw new Error('no agent');
      sara.path = `${tmp}/agents/sara`;
      const co = `${sara.path}/workspace/companions/helper`;
      mkdirSync(sara.path, { recursive: true }); // disks.ensure made it
      spyOn(util, 'run').mockReturnValue([0, '']);
      apply.seedCompanion(cfg, companion('helper'));
      expect(existsSync(`${co}/package.json`)).toBe(true);
      expect(existsSync(`${co}/node_modules`)).toBe(false);
      expect(existsSync(`${co}/.git`)).toBe(false); // git init ran through run, mocked here
    } finally {
      done();
    }
  });

  test("never written through a link the agent put in the checkout's way", () => {
    const [tmp, done] = tempDir();
    try {
      const cfg = resolve(undefined, { cluster__data: tmp });
      const sara = cfg.agents[0];
      if (!sara) throw new Error('no agent');
      sara.path = `${tmp}/agents/sara`;
      mkdirSync(`${sara.path}/workspace`, { recursive: true });
      mkdirSync(`${tmp}/outside`);
      symlinkSync(`${tmp}/outside`, `${sara.path}/workspace/companions`);
      const run = spyOn(util, 'run').mockReturnValue([0, '']);
      expect(() => {
        apply.seedCompanion(cfg, companion('helper'));
      }).toThrow(`${sara.path}/workspace/companions is a symlink`);
      expect(readdirSync(`${tmp}/outside`)).toEqual([]);
      expect(run).not.toHaveBeenCalled(); // no git, no chown -R
    } finally {
      done();
    }
  });
});

// A checkout runs `bun test` with the template's bunfig.toml: every file it preloads has to come with it, or no test
// in the checkout can run.
describe('the template tree', () => {
  test('carries every file its bunfig.toml preloads', () => {
    const [dst, done] = tempDir();
    try {
      template.writeTemplate(dst);
      const bunfig = readFileSync(join(dst, 'bunfig.toml'), 'utf8');
      const preloads = [...bunfig.matchAll(/^preload\s*=\s*\[([^\]]*)\]/gmu)].flatMap((m) =>
        [...(m[1] ?? '').matchAll(/"([^"]+)"/gu)].map((p) => p[1] ?? ''),
      );
      expect(preloads.length).toBeGreaterThan(0);
      for (const p of preloads) expect(existsSync(join(dst, p))).toBe(true);
      expect(existsSync(join(dst, 'scripts', 'test-watch.ts'))).toBe(true); // the guard's watch thread
    } finally {
      done();
    }
  });
});
