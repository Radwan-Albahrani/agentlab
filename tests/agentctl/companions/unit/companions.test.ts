// Ported from cli/tests/test_cli.py: AgentCompanions, AgentNative, Revive and StatusOfCompanions.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import * as apply from '#agentctl/src/features/apply/index.ts';
import type { Apply } from '#agentctl/src/features/apply/command.ts';
import { CompanionsArchiveService } from '#agentctl/src/features/companions/archive.service.ts';
import { CompanionsCommand } from '#agentctl/src/features/companions/command.ts';
import * as config from '#agentctl/src/core/config.ts';
import { Effect } from 'effect';
import {
  deploy,
  images,
  StacksBuilderService,
  StacksCoolifyService,
  StacksDeployService,
  StacksImagesService,
  StacksPinsService,
  type StacksDeploy,
} from '#agentctl/src/features/stacks/index.ts';
import { Steps } from '#agentctl/src/core/steps.ts';
import { Treehash } from '#agentctl/src/core/treehash.ts';
import { edge } from '#agentctl/src/core/utils/edge.ts';
import { disks } from '#agentctl/src/features/storage/index.ts';
import * as lock from '#agentctl/src/core/lock.ts';
import { main } from '#agentctl/src/main.ts';
import * as privileges from '#agentctl/src/features/privileges/command.ts';
import { storagegc, wslhost } from '#agentctl/src/features/safeguards/index.ts';
import * as util from '#agentctl/src/core/util.ts';
import { FAILED, Needs, NEEDS, Plan } from '#agentctl/src/core/util.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { statusWith } from '#tests/agentctl/support/status.ts';

// What an Effect fails with.
const failing = <A, E extends Error>(effect: Effect.Effect<A, E>): Promise<E> => Effect.runPromise(Effect.flip(effect));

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
  let companions: ReturnType<typeof CompanionsCommand.make>;

  beforeEach(() => {
    path = `${tmp}/cluster.toml`;
    writeFileSync(
      path,
      BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) +
        '\n[companion_policy]\nmax_per_agent = 2\n' +
        '\n[[companions]]\nname = "seeded-bot"\nagent = "omar"\n',
    );
    applied = [];
    const fake = utilWith({ needRoot: () => Effect.void });
    const applying = {
      apply: (
        _cfg: unknown,
        _path: unknown,
        _dry: unknown,
        _stack: unknown,
        _build: unknown,
        only?: ReadonlySet<string>,
      ) =>
        Effect.sync(() => {
          applied.push(only ?? null);
          return { changed_files: [], companion_templates: {}, conversions: [] };
        }),
    } as unknown as Apply;
    companions = CompanionsCommand.make(
      fake,
      config.Config.make(fake),
      applying,
      { remove: () => Effect.void } as unknown as StacksDeploy,
      CompanionsArchiveService.make(fake),
    );
  });

  const names = (): string[] =>
    config
      .load(path)
      .companions.map((c) => c.name)
      .sort();

  test('create records it and deploys only that stack', async () => {
    await Effect.runPromise(companions.create(path, 'sara', 'helper', 'Helper'));
    const cfg = config.load(path);
    const helper = cfg.companions.find((c) => c.name === 'helper');
    expect([helper?.agent, helper?.display_name]).toEqual(['sara', 'Helper']);
    expect(applied.at(-1)).toEqual(new Set(['agentlab-companion-helper']));
    const shown = JSON.parse(config.toJson(cfg)) as { companions: Record<string, unknown>[] };
    expect(shown.companions[0]).not.toHaveProperty('created_by');
  });

  test('names, the cap and the policy', async () => {
    const create = (agent: string, name: string) => Effect.runPromise(companions.create(path, agent, name));
    expect((await failing(companions.create(path, 'sara', 'seeded-bot'))).message).toMatch(/taken/);
    expect((await failing(companions.create(path, 'sara', 'X'))).message).toMatch(/2-30/);
    await create('sara', 'one');
    await create('sara', 'two');
    expect((await failing(companions.create(path, 'sara', 'three'))).message).toMatch(/limit is 2/);
    await create('omar', 'three-b');
    expect((await failing(companions.create(path, 'omar', 'three-c'))).message).toMatch(/limit is 2/);
    const text = readFileSync(path, 'utf8').replace('max_per_agent = 2', 'max_per_agent = 0');
    writeFileSync(path, text);
    await create('sara', 'three');
    writeFileSync(path, text.replace('max_per_agent = 0', 'max_per_agent = 0\nself_service = false'));
    expect(await failing(companions.create(path, 'omar', 'four'))).toBeInstanceOf(Needs);
  });

  test("only the companion's own agent removes it, and it stays removed", async () => {
    expect((await failing(companions.remove(path, 'sara', 'seeded-bot'))).message).toMatch(/has no companion/);
    mkdirSync(`${tmp}/companions/seeded-bot`, { recursive: true });
    await Effect.runPromise(companions.remove(path, 'omar', 'seeded-bot'));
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
    spyOn(storagegc.host, 'df').mockReturnValue(null); // a docker on the machine running the tests takes seconds to answer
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

  test('an apply names its phases that took a second or more', async () => {
    noHost();
    let now = 0;
    spyOn(util.clock, 'monotonic').mockImplementation(() => {
      now += 1.2; // a phase reads the clock at its start and its end: 1.2 s
      return now;
    });
    const slow = await apply.apply(config.load(path), path, true);
    expect(slow.slow?.length).toBeGreaterThan(10);
    expect(slow.slow).toContain('base packages 1.2s');
    expect(slow.slow?.every((l) => /^[a-z ]+ \d+\.\ds$/.test(l))).toBe(true);
  });

  test("a dry-run apply lists an ext4 disk's conversion once, after mounting it", async () => {
    noHost();
    appendFileSync(path, '\n[storage]\nmode = "per-person"\nperson_size = "1g"\n');
    mkdirSync(`${tmp}/disks`);
    writeFileSync(`${tmp}/disks/sara-example-com.img`, '');
    // blkid finds ext4 on it; every other command is for a bare machine
    spyOn(util, 'run').mockImplementation((cmd) => (cmd[0] === 'blkid' ? [0, 'ext4\n'] : [1, '']));
    const [code, out] = await runCli('--config', path, '--json', 'apply', '--dry-run');
    const data = JSON.parse(out) as Report;
    expect(data.error).toBe('');
    expect(code).toBe(0);
    const changes = data.changes.map((c) => c.change);
    const converts = changes.flatMap((c, i) => (c.startsWith('convert the sara-example-com disk to btrfs') ? [i] : []));
    expect(converts.length).toBe(1);
    expect(changes.indexOf(`mount the sara-example-com disk at ${tmp}/people/sara-example-com`)).toBeLessThan(
      converts[0] ?? -1,
    );
  });
});

describe('Revive', () => {
  test('without Docker a stack has no containers', () => {
    // a dry run on a machine without Docker (or with its daemon down) plans the deploy instead of waiting on
    // "containers" made of the error's words
    spyOn(util, 'run').mockReturnValue([127, 'docker: not installed']);
    expect(deploy.containers(resolve(), 'agentlab-core', 'edge')).toEqual([]);
  });

  // the deploy service over a util whose `run` answers by `answer`, and a clock that doesn't wait
  function deployWith(answer: (cmd: string[]) => [number, string] | undefined): StacksDeploy {
    const fake = utilWith({ run: fakeRun((cmd) => answer(cmd)), sleep: () => Effect.void });
    const pinning = StacksPinsService.make(fake);
    return StacksDeployService.make(
      fake,
      StacksCoolifyService.make(fake),
      StacksImagesService.make(fake, Steps.make(false), Treehash.make(), pinning, StacksBuilderService.make(fake)),
    );
  }

  test('stopped services start again and one-off containers stay down', async () => {
    const cfg = resolve();
    const states: Record<string, [string, string]> = { hub1: ['hub-x', 'unless-stopped'], job1: ['setup-x', 'no'] };
    const service = deployWith((cmd) => {
      if (cmd[1] === 'ps') {
        if (!cmd.includes('label=com.docker.compose.project=agentlab-core')) return [0, ''];
        return [0, cmd.includes('-a') ? 'edge1\nhub1\njob1' : 'edge1'];
      }
      const [name, policy] = states[cmd.at(-1) ?? ''] ?? ['', ''];
      return [0, `/${name} ${policy}`];
    });
    util.OUT.changes.length = 0;
    await edge.promise(service.revive(cfg, new Plan(true)));
    expect(util.OUT.changes.map((c) => [c.change, c.command])).toEqual([
      ['start hub-x (it was stopped)', ['docker', 'start', 'hub1']],
    ]);
  });

  test('a container replaced mid-look is read again and its replacement connected', async () => {
    const cfg = resolve();
    const listed = ['old-hub', 'new-hub']; // Coolify was still recreating the hub on the first listing
    const service = deployWith((cmd) => {
      if (cmd[1] === 'ps')
        return [0, cmd.includes('label=com.docker.compose.service=hub') ? (listed.shift() ?? '') : ''];
      return cmd.at(-1) === 'old-hub' ? [1, 'Error: no such object: old-hub'] : [0, '{}'];
    });
    util.OUT.changes.length = 0;
    await edge.promise(service.connect(cfg, new Plan(true)));
    const hub = util.OUT.changes.filter((c) => c.change.startsWith('connect hub')).map((c) => c.command ?? []);
    expect(hub.length).toBeGreaterThan(0);
    expect(hub.every((cmd) => cmd.at(-1) === 'new-hub')).toBe(true); // never the one that went
  });

  test('a stack deployed in this run is left to its deploy', async () => {
    deploy.DEPLOYED.add('agentlab-core');
    const service = deployWith(() => {
      throw new Error('looked at a stack being deployed');
    });
    util.OUT.changes.length = 0;
    await edge.promise(service.revive(resolve(), new Plan(true), new Set(['agentlab-core'])));
    expect(util.OUT.changes).toEqual([]);
  });
});

describe('StatusOfCompanions', () => {
  test('each companion shows its own state, and its error when readable', async () => {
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
    spyOn(disks, 'usage').mockReturnValue(null);
    const { collect } = statusWith({
      util: { run: fakeRun(() => undefined) },
      deploy: { containers: () => Effect.succeed([]) },
    });
    const absent = { state: 'absent', health: '', container: '' };
    expect((await Effect.runPromise(collect.collect(cfg))).companions).toEqual([
      { name: 'helper', agent: 'sara', ...absent, status: 'failed', error: 'bad token' },
      { name: 'quiet', agent: 'sara', ...absent },
      { name: 'linked', agent: 'sara', ...absent },
    ]);
  });
});
