// Ported from cli/tests/test_cli.py: AgentCompanions, AgentNative, Revive and StatusOfCompanions.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import * as apply from '../src/apply.ts';
import * as companions from '../src/companions.ts';
import * as config from '../src/config.ts';
import * as deploy from '../src/deploy.ts';
import * as disks from '../src/disks.ts';
import * as images from '../src/images.ts';
import * as lock from '../src/lock.ts';
import { main } from '../src/main.ts';
import * as privileges from '../src/privileges.ts';
import * as status from '../src/status.ts';
import * as util from '../src/util.ts';
import { FAILED, Needs, NEEDS, Plan } from '../src/util.ts';
import * as wslhost from '../src/wslhost.ts';
import { BASE, quiet, resolve, tempDir } from './helpers.ts';

let tmp: string;
let done: () => void;

beforeEach(() => {
  [tmp, done] = tempDir();
  spyOn(wslhost, 'isWsl').mockReturnValue(false);
  quiet();
});

afterEach(() => {
  mock.restore();
  deploy.DEPLOYED.clear();
  done();
  quiet();
});

describe('AgentCompanions', () => {
  let path: string;
  let applied: (ReadonlySet<string> | null)[];

  beforeEach(() => {
    path = `${tmp}/cluster.toml`;
    writeFileSync(
      path,
      BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) +
        '\n[companion_policy]\nmax_per_agent = 2\n' +
        '\n[[companions]]\nname = "seeded-bot"\nagent = "omar"\n',
    );
    applied = [];
    spyOn(util, 'needRoot').mockImplementation(() => undefined);
    spyOn(apply, 'apply').mockImplementation((cfg, _path, _dry, _stack, _build, only) => {
      applied.push(only ?? null);
      return Promise.resolve({ changed_files: [], companion_templates: {}, conversions: [], cluster: cfg });
    });
    spyOn(deploy, 'remove').mockResolvedValue(undefined);
  });

  const names = (): string[] =>
    config
      .load(path)
      .companions.map((c) => c.name)
      .sort();
  const apps = (name: string): string[] => config.load(path).companions.find((c) => c.name === name)?.apps ?? [];

  test('create records it and deploys only that stack', async () => {
    await companions.create(path, 'sara', 'helper', 'Helper');
    const cfg = config.load(path);
    const helper = cfg.companions.find((c) => c.name === 'helper');
    expect([helper?.agent, helper?.display_name]).toEqual(['sara', 'Helper']);
    expect(applied.at(-1)).toEqual(new Set(['agentlab-companion-helper']));
    const shown = JSON.parse(config.toJson(cfg)) as { companions: Record<string, unknown>[] };
    expect(shown.companions[0]).not.toHaveProperty('created_by');
  });

  test('create on several apps, then connect and disconnect', async () => {
    await companions.create(path, 'sara', 'tg', 'Tg', ['telegram']);
    expect(apps('tg')).toEqual(['telegram']);
    expect(companions.create(path, 'sara', 'irc', 'Irc', ['irc'])).rejects.toThrow(
      /not one of slack, telegram, whatsapp, discord/,
    );
    expect(companions.create(path, 'sara', 'irc', 'Irc', ['slack', 'slack'])).rejects.toThrow(/twice/);
    await companions.connect(path, 'sara', 'tg', 'slack');
    expect(apps('tg')).toEqual(['telegram', 'slack']);
    expect(applied.at(-1)).toEqual(new Set(['agentlab-companion-tg']));
    expect(companions.connect(path, 'sara', 'tg', 'slack')).rejects.toThrow(/already on slack/);
    expect(companions.connect(path, 'omar', 'tg', 'slack')).rejects.toThrow(/has no companion/);
    await companions.disconnect(path, 'sara', 'tg', 'telegram');
    expect(apps('tg')).toEqual(['slack']);
    expect(companions.disconnect(path, 'sara', 'tg', 'slack')).rejects.toThrow(/only app/);
    expect(companions.disconnect(path, 'sara', 'tg', 'telegram')).rejects.toThrow(/not on telegram/);
  });

  test('Discord is an app like Telegram: no bridge, no archive to make', async () => {
    await companions.create(path, 'sara', 'dc', 'Dc', ['discord']);
    expect(apps('dc')).toEqual(['discord']);
    await companions.connect(path, 'sara', 'dc', 'slack');
    expect(apps('dc')).toEqual(['discord', 'slack']);
    const run = spyOn(util, 'run');
    await companions.disconnect(path, 'sara', 'dc', 'discord');
    expect(apps('dc')).toEqual(['slack']);
    expect(run).not.toHaveBeenCalled();
    expect(existsSync(`${tmp}/discord`)).toBe(false);
  });

  test('taking WhatsApp off logs its device out and archives the session', async () => {
    await companions.create(path, 'sara', 'wa', 'Wa', ['slack', 'whatsapp']);
    const session = `${tmp}/whatsapp/wa`;
    mkdirSync(session, { recursive: true });
    const ran: string[][] = [];
    spyOn(deploy, 'containers').mockReturnValue(['c1']);
    const realRun = util.run;
    spyOn(util, 'run').mockImplementation((cmd, opts) => {
      if (cmd[0] === 'mv') return realRun(cmd, opts);
      ran.push(cmd);
      return [0, ''];
    });
    await companions.disconnect(path, 'sara', 'wa', 'whatsapp');
    expect(apps('wa')).toEqual(['slack']);
    expect(ran.length).toBe(1);
    const cmd = ran[0] ?? [];
    expect([cmd.slice(0, 4), cmd.at(-1)]).toEqual([['docker', 'exec', 'c1', 'sh'], 'wa']);
    expect(cmd[5]).toContain('http://127.0.0.1:3000/app/logout');
    expect(existsSync(session)).toBe(false);
    expect(readdirSync(`${tmp}/whatsapp/.removed`).length).toBe(1);
  });

  test('connecting a companion from before apps rewrites its entry', async () => {
    mkdirSync(`${tmp}/state`, { recursive: true });
    writeFileSync(
      config.stateFile(tmp),
      JSON.stringify({ companions: [{ name: 'leafy', agent: 'sara', app: 'slack', kind: 'slack' }] }),
    );
    await companions.connect(path, 'sara', 'leafy', 'telegram');
    const state = JSON.parse(readFileSync(config.stateFile(tmp), 'utf8')) as { companions: Record<string, unknown>[] };
    const entry = state.companions.find((e) => e['name'] === 'leafy') ?? {};
    expect([entry['apps'], 'app' in entry, 'kind' in entry]).toEqual([['slack', 'telegram'], false, false]);
  });

  test('names, the cap and the policy', async () => {
    expect(companions.create(path, 'sara', 'seeded-bot')).rejects.toThrow(/taken/);
    expect(companions.create(path, 'sara', 'X')).rejects.toThrow(/2-30/);
    await companions.create(path, 'sara', 'one');
    await companions.create(path, 'sara', 'two');
    expect(companions.create(path, 'sara', 'three')).rejects.toThrow(/limit is 2/);
    await companions.create(path, 'omar', 'three-b');
    expect(companions.create(path, 'omar', 'three-c')).rejects.toThrow(/limit is 2/);
    const text = readFileSync(path, 'utf8').replace('max_per_agent = 2', 'max_per_agent = 0');
    writeFileSync(path, text);
    await companions.create(path, 'sara', 'three');
    writeFileSync(path, text.replace('max_per_agent = 0', 'max_per_agent = 0\nself_service = false'));
    expect(companions.create(path, 'omar', 'four')).rejects.toBeInstanceOf(Needs);
  });

  test("only the companion's own agent removes it, and it stays removed", async () => {
    expect(companions.remove(path, 'sara', 'seeded-bot')).rejects.toThrow(/has no companion/);
    mkdirSync(`${tmp}/companions/seeded-bot`, { recursive: true });
    await companions.remove(path, 'omar', 'seeded-bot');
    expect(names()).toEqual([]);
    const archived = readdirSync(`${tmp}/companions/.removed`);
    expect(archived[0]).toStartWith('seeded-bot-');
  });

  test('seeding happens once', () => {
    const cfg = config.load(path);
    expect(cfg.seed).toEqual(['seeded-bot']);
    config.persistSeeds(cfg);
    const again = config.load(path);
    expect(again.seed).toEqual([]);
    expect(again.companions.map((c) => c.name)).toEqual(['seeded-bot']);
    expect(JSON.parse(config.toJson(again))).not.toHaveProperty('seed');
  });
});

describe('AgentNative', () => {
  let path: string;

  beforeEach(() => {
    path = `${tmp}/cluster.toml`;
    writeFileSync(path, BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`));
    spyOn(privileges, 'elevate').mockImplementation(() => undefined);
    spyOn(lock, 'openLock').mockReturnValue(undefined); // never the host's real change lock
  });

  async function runCli(...argv: string[]): Promise<[number, string]> {
    let out = '';
    spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await main(argv);
    mock.restore();
    spyOn(wslhost, 'isWsl').mockReturnValue(false);
    spyOn(privileges, 'elevate').mockImplementation(() => undefined);
    spyOn(lock, 'openLock').mockReturnValue(undefined);
    return [code, out];
  }

  interface Report {
    ok: boolean;
    error: string;
    result: { agents: { id: string }[] };
    changes: { change: string; done: boolean }[];
  }

  test('--json output', async () => {
    const [code, out] = await runCli('--config', path, '--json', 'agent', 'list');
    expect(code).toBe(0);
    const data = JSON.parse(out) as Report;
    expect(data.ok).toBe(true);
    expect(data.result.agents.map((a) => a.id)).toEqual(['sara', 'omar']);
  });

  test('global options may come last', async () => {
    const [code, out] = await runCli('agent', 'list', '--json', '--config', path);
    expect(code).toBe(0);
    expect((JSON.parse(out) as Report).result.agents.map((a) => a.id)).toEqual(['sara', 'omar']);
  });

  test('a destructive change needs --yes and says so', async () => {
    const [code, out] = await runCli('--config', path, '--json', 'agent', 'remove', 'omar');
    expect(code).toBe(NEEDS);
    expect((JSON.parse(out) as Report).error).toContain('--yes');
    expect(readFileSync(path, 'utf8')).toContain('id = "omar"');
  });

  test('a bad config fails with exit 1', async () => {
    appendFileSync(path, '\n[mystery]\n');
    const [code, out] = await runCli('--config', path, '--json', 'config');
    expect(code).toBe(FAILED);
    expect((JSON.parse(out) as Report).error).toContain('unknown section [mystery]');
  });

  function noHost(): void {
    spyOn(util, 'run').mockReturnValue([1, '']); // no Docker, no disks' tools: a bare machine
    spyOn(images, 'present').mockReturnValue(true);
  }

  test('a dry-run apply lists its changes and touches nothing', async () => {
    noHost();
    const [code, out] = await runCli('--config', path, '--json', 'apply', '--dry-run');
    const data = JSON.parse(out) as Report;
    expect(data.error).toBe('');
    expect(code).toBe(0);
    const changes = data.changes.map((c) => c.change);
    expect(changes.some((c) => c.startsWith('create network agentlab-sara (10.207.1.0/24)'))).toBe(true);
    expect(changes.some((c) => c.includes('deploy agentlab-core'))).toBe(true);
    expect(data.changes.every((c) => c.done)).toBe(false);
    expect(readdirSync(tmp)).toEqual(['cluster.toml']);
  });

  test("a dry-run apply lists an ext4 disk's conversion once, after mounting it", async () => {
    noHost();
    const img = `${tmp}/sara.img`;
    writeFileSync(img, '');
    const u: disks.Unit = { name: 'sara', image: img, mount: `${tmp}/mnt`, size: '1g', stacks: [] };
    spyOn(disks, 'units').mockReturnValue([u]);
    spyOn(disks, 'fsType').mockReturnValue('ext4');
    const [code, out] = await runCli('--config', path, '--json', 'apply', '--dry-run');
    const data = JSON.parse(out) as Report;
    expect(data.error).toBe('');
    expect(code).toBe(0);
    const changes = data.changes.map((c) => c.change);
    const converts = changes.flatMap((c, i) => (c.startsWith('convert the sara disk to btrfs') ? [i] : []));
    expect(converts.length).toBe(1);
    expect(changes.indexOf(`mount the sara disk at ${tmp}/mnt`)).toBeLessThan(converts[0] ?? -1);
  });
});

describe('Revive', () => {
  test('without Docker a stack has no containers', () => {
    // a dry run on a machine without Docker (or with its daemon down) plans the deploy instead of waiting on
    // "containers" made of the error's words
    spyOn(util, 'run').mockReturnValue([127, 'docker: not installed']);
    expect(deploy.containers(resolve(), 'agentlab-core', 'edge')).toEqual([]);
  });

  test('stopped services start again and one-off containers stay down', async () => {
    const cfg = resolve();
    const states: Record<string, [string, string]> = { hub1: ['hub-x', 'unless-stopped'], job1: ['setup-x', 'no'] };
    spyOn(deploy, 'containers').mockImplementation((_cfg, stack, _service, allStates) => {
      if (stack !== 'agentlab-core') return [];
      return allStates ? ['edge1', 'hub1', 'job1'] : ['edge1'];
    });
    spyOn(util, 'run').mockImplementation((cmd) => {
      const [name, policy] = states[cmd.at(-1) ?? ''] ?? ['', ''];
      return [0, `/${name} ${policy}`];
    });
    const plan = new Plan(true);
    const did: [string, string[] | null | undefined][] = [];
    spyOn(plan, 'do').mockImplementation((what, cmd) => {
      did.push([what, cmd]);
      return Promise.resolve(undefined);
    });
    await deploy.revive(cfg, plan);
    expect(did).toEqual([['start hub-x (it was stopped)', ['docker', 'start', 'hub1']]]);
  });

  test('a container replaced mid-look is read again and its replacement connected', async () => {
    const cfg = resolve();
    const listed = [['old-hub'], ['new-hub']]; // Coolify was still recreating the hub on the first listing
    spyOn(deploy, 'containers').mockImplementation((_cfg, _stack, service) =>
      service === 'hub' ? (listed.shift() ?? []) : [],
    );
    spyOn(util, 'run').mockImplementation((cmd) =>
      cmd.at(-1) === 'old-hub' ? [1, 'Error: no such object: old-hub'] : [0, '{}'],
    );
    const plan = new Plan(true);
    const did: [string, string[] | null | undefined][] = [];
    spyOn(plan, 'do').mockImplementation((what, cmd) => {
      did.push([what, cmd]);
      return Promise.resolve(undefined);
    });
    await deploy.connect(cfg, plan);
    const hub = did.filter(([what]) => what.startsWith('connect hub')).map(([, cmd]) => cmd ?? []);
    expect(hub.length).toBeGreaterThan(0);
    expect(hub.every((cmd) => cmd.at(-1) === 'new-hub')).toBe(true); // never the one that went
  });

  test('a stack deployed in this run is left to its deploy', async () => {
    deploy.DEPLOYED.add('agentlab-core');
    spyOn(deploy, 'containers').mockImplementation(() => {
      throw new Error('looked at a stack being deployed');
    });
    const plan = new Plan(true);
    const doing = spyOn(plan, 'do');
    await deploy.revive(resolve(), plan, new Set(['agentlab-core']));
    expect(doing).not.toHaveBeenCalled();
  });
});

describe('StatusOfCompanions', () => {
  test('each companion shows its own state, and its error when readable', () => {
    const cfg = resolve(
      `${BASE}\n[[companions]]\nname = "helper"\nagent = "sara"\n` +
        '\n[[companions]]\nname = "quiet"\nagent = "sara"\n\n[[companions]]\nname = "linked"\nagent = "sara"\n',
      { cluster__data: tmp },
    );
    for (const a of cfg.agents) a.path = `${tmp}/${a.id}`;
    const own = `${tmp}/sara/workspace/.companion`;
    for (const name of ['helper', 'linked']) mkdirSync(`${own}/${name}`, { recursive: true });
    writeFileSync(`${own}/helper/status.json`, JSON.stringify({ state: 'failed', error: 'bad token', updated: 1 }));
    writeFileSync(`${tmp}/elsewhere.json`, JSON.stringify({ state: 'running' }));
    symlinkSync(`${tmp}/elsewhere.json`, `${own}/linked/status.json`); // an agent's link: never followed
    spyOn(deploy, 'containers').mockReturnValue([]);
    spyOn(disks, 'usage').mockReturnValue(null);
    spyOn(util, 'run').mockReturnValue([0, '']);
    const absent = { state: 'absent', health: '', container: '' };
    expect(status.collect(cfg).companions).toEqual([
      { name: 'helper', agent: 'sara', ...absent, status: 'failed', error: 'bad token' },
      { name: 'quiet', agent: 'sara', ...absent },
      { name: 'linked', agent: 'sara', ...absent },
    ]);
  });
});
