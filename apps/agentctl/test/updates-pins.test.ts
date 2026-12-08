// Third-party pins (versions.json) and what breaks them: a held version runs its previous one, a stack whose pinned
// image doesn't come up is rolled back with its data put back, and the agent image's build pins are held as a whole.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '../src/config.ts';
import * as deploy from '../src/deploy.ts';
import * as deps from '../src/deps.ts';
import * as health from '../src/health.ts';
import * as images from '../src/images.ts';
import * as pins from '../src/pins.ts';
import * as render from '../src/render.ts';
import * as rollout from '../src/rollout.ts';
import * as util from '../src/util.ts';
import { Plan } from '../src/util.ts';
import { BASE, quiet, resolve, tempDir } from './helpers.ts';

let dir = '';
let done: () => void = () => undefined;
let cfg: Cluster;

beforeEach(() => {
  [dir, done] = tempDir();
  cfg = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${dir}"`));
  quiet();
});
afterEach(() => {
  mock.restore(); // a spy left on deploy.deploy would carry its calls into the next test
  done();
});

const real = util.run; // before any test spies on it
const FILES = pins.versions().images.filebrowser;
const OLDER = 'gtstef/filebrowser:2.0.1-stable';

describe('pins', () => {
  test('a held version runs its previous one, only while the pin still names it', () => {
    expect(pins.image(cfg, 'filebrowser')).toBe(FILES);
    pins.holdBack(cfg, 'image:filebrowser', FILES, OLDER, 'deploy', 'it crashed');
    expect(pins.image(cfg, 'filebrowser')).toBe(OLDER);
    expect(deps.line(deps.read(cfg))).toBe(`held: filebrowser@${deps.shortVersion(FILES)} (deploy)`);
    pins.holdBack(cfg, 'image:filebrowser', 'gtstef/filebrowser:1.9.0-stable', OLDER, 'deploy', 'old news');
    expect(pins.image(cfg, 'filebrowser')).toBe(FILES); // the pin moved past what was held
    expect(deps.read(cfg).held).toEqual([]);
    pins.pruneRolledBack(cfg);
    expect(pins.rolledBack(cfg)).toEqual({});
  });

  test('build pins as the Dockerfile takes them; a held one builds on the version before', () => {
    const args = pins.buildArgs(pins.builds(cfg));
    expect(Object.keys(args)).toEqual([
      'NODE_IMAGE',
      'GIT_VERSION',
      'TTYD_VERSION',
      'PCTX_VERSION',
      'PCTX_SHA256',
      'CBM_VERSION',
      'CBM_SHA256',
    ]);
    expect(args['PCTX_SHA256']).toMatch(/^[0-9a-f]{64}$/);
    expect(args['CBM_SHA256']).toMatch(/^[0-9a-f]{64}$/);
    const before = { ...pins.builds(cfg), node: 'node:26.12.0-bookworm' };
    expect(rollout.holdBuilds(cfg, before, 'build', 'apt failed')).toEqual([`node ${pins.versions().builds.node}`]);
    expect(pins.builds(cfg).node).toBe('node:26.12.0-bookworm');
    expect(pins.builds(cfg).git).toBe(pins.versions().builds.git);
  });

  test("a failed update takes the agent image back, but holds its build pins only when agents weren't healthy", async () => {
    const before = { ...pins.builds(cfg), node: 'node:26.12.0-bookworm' };
    const ran: string[][] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      ran.push(cmd);
      return [0, ''];
    });
    const deployed = spyOn(deploy, 'deploy').mockResolvedValue(true);
    const state = spyOn(health, 'state').mockReturnValue(['healthy', '']);
    // a companion failed to come up: the agents are fine, nothing is held
    expect(await rollout.rollBackAgentImage(cfg, new Plan(false), before, 'companion failed')).toEqual([]);
    expect(ran.filter((c) => c[1] === 'tag')).toHaveLength(1);
    expect(deployed).not.toHaveBeenCalled();
    expect(pins.builds(cfg).node).toBe(pins.versions().builds.node);
    // an agent that isn't healthy blames the image: held, and the agent deployed again on the one before
    state.mockReturnValue(['unhealthy', 'exited']);
    expect(await rollout.rollBackAgentImage(cfg, new Plan(false), before, 'agents down')).toEqual([
      `node ${pins.versions().builds.node}`,
    ]);
    expect(deployed).toHaveBeenCalledTimes(cfg.agents.filter((a) => !a.image).length);
  });

  test('which pin an image belongs to, by registry and repository', () => {
    expect(pins.pinOf('gtstef/filebrowser:9.9.9-stable')).toBe('filebrowser');
    expect(pins.pinOf('docker.io/library/traefik:v9.0.0')).toBeUndefined(); // written another way: not ours to judge
    expect(pins.pinOf('traefik:v9.0.0')).toBe('traefik');
    expect(pins.pinOf('agentlab/agent:latest')).toBeUndefined();
  });

  test('the image refresh week is ISO', () => {
    expect(images.refreshWeek(new Date('2026-12-03T12:00:00Z'))).toBe('2026-W49');
    expect(images.refreshWeek(new Date('2027-01-01T12:00:00Z'))).toBe('2026-W53');
    expect(images.refreshWeek(new Date('2027-01-04T12:00:00Z'))).toBe('2027-W01');
  });
});

test('images of a rendered compose file, by service', () => {
  const text =
    'name: x\nservices:\n  agent:\n    image: "agentlab/agent:latest"\n  files:\n    restart: no\n    image: "gtstef/filebrowser:2.1.0-stable"\nnetworks:\n  a:\n    image: "nope"\n';
  expect([...rollout.composeImages(text)]).toEqual([
    ['agent', 'agentlab/agent:latest'],
    ['files', 'gtstef/filebrowser:2.1.0-stable'],
  ]);
});

describe('a Files app update that breaks', () => {
  const stack = 'agentlab-agent-sara';
  let deployed: string[];
  let state: [string, string];
  let restarts: string;

  beforeEach(() => {
    deployed = [];
    state = ['restarting', 'exit 1'];
    restarts = '4';
    const compose = deploy.composeFile(cfg, stack);
    mkdirSync(join(compose, '..'), { recursive: true });
    writeFileSync(
      compose,
      `services:\n  agent:\n    image: "agentlab/agent:latest"\n  files:\n    image: "${FILES}"\n`,
    );
    const data = render.filesData(cfg, cfg.agents[0] as Cluster['agents'][number]);
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'database.db'), 'before');
    spyOn(util, 'run').mockImplementation((cmd, opts) => {
      if (cmd[0] !== 'docker') return real(cmd, opts);
      const f = cmd.at(-2) ?? '';
      if (f.includes('Config.Image')) return [0, cmd.at(-1) === 'files-cid' ? OLDER : 'agentlab/agent:latest'];
      if (f.includes('RestartCount')) return [0, restarts];
      if (cmd[1] === 'logs') return [0, 'panic: config: unknown key'];
      return [0, ''];
    });
    spyOn(deploy, 'containers').mockImplementation((_c, _s, service) => [`${service ?? 'any'}-cid`]);
    spyOn(deploy, 'whyDeploy').mockReturnValue(new deploy.Reason('changed'));
    spyOn(deploy, 'deploy').mockImplementation((_c, s) => {
      deployed.push(s);
      if (deployed.length === 1) writeFileSync(join(data, 'database.db'), 'migrated by the new version');
      return Promise.resolve(true);
    });
    spyOn(health, 'serviceState').mockImplementation(() => state);
    spyOn(render, 'allFiles').mockImplementation(
      () =>
        new Map([
          [
            `compose/${stack}/docker-compose.yml`,
            `services:\n  agent:\n    image: "agentlab/agent:latest"\n  files:\n    image: "${pins.image(cfg, 'filebrowser')}"\n`,
          ],
        ]),
    );
  });

  test('is rolled back: the version before runs on its data as it was, and the new one is held', async () => {
    const data = render.filesData(cfg, cfg.agents[0] as Cluster['agents'][number]);
    expect(
      await rollout.deployStack(cfg, stack, 'agent', 'sara', new Plan(false), false, () => Promise.resolve()),
    ).toBe(true);
    expect(deployed).toEqual([stack, stack]);
    expect(pins.rolledBack(cfg)['image:filebrowser']).toMatchObject({
      version: FILES,
      previous: OLDER,
      check: 'deploy',
    });
    expect(pins.rolledBack(cfg)['image:filebrowser']?.log).toContain('panic: config: unknown key');
    expect(readFileSync(deploy.composeFile(cfg, stack), 'utf8')).toContain(OLDER);
    expect(readFileSync(join(data, 'database.db'), 'utf8')).toBe('before'); // the migration undone
    expect(existsSync(`${data}${rollout.SNAPSHOT}`)).toBe(false);
    expect(util.OUT.warnings.join(' ')).toContain('rolled back to');
  });

  test('that comes up and stays up is kept, its snapshot dropped', async () => {
    state = ['running', ''];
    restarts = '0';
    const data = render.filesData(cfg, cfg.agents[0] as Cluster['agents'][number]);
    await rollout.deployStack(cfg, stack, 'agent', 'sara', new Plan(false), false, () => Promise.resolve());
    expect(deployed).toEqual([stack]);
    expect(pins.rolledBack(cfg)).toEqual({});
    expect(existsSync(`${data}${rollout.SNAPSHOT}`)).toBe(false);
  });
});

describe('an image build that fails', () => {
  const before = (): Record<string, string> => ({ ...pins.builds(cfg), git: '2.0.0' });
  const step = new util.Failed(
    'docker build failed (1): ERROR: failed to solve: process "/bin/sh -c make" did not complete successfully: exit code: 2',
  );
  const cancelled = new util.Failed(
    'docker build failed (1): #58 exporting to image\n#58 CANCELED\nERROR: failed to build: failed to solve: Canceled: context canceled',
  );

  test('in a step of its own holds the build pins and builds again on the ones before', async () => {
    const build = spyOn(images, 'build').mockRejectedValueOnce(step).mockResolvedValueOnce(['agent']);
    expect(await rollout.build(cfg, new Plan(false), before())).toEqual(['agent']);
    expect(build).toHaveBeenCalledTimes(2);
    expect(pins.rolledBack(cfg)['build:git']?.previous).toBe('2.0.0');
    expect(pins.builds(cfg).git).toBe('2.0.0');
  });

  test('by a cancelled export holds nothing and builds once more', async () => {
    const build = spyOn(images, 'build').mockRejectedValueOnce(cancelled).mockResolvedValueOnce(['agent']);
    expect(await rollout.build(cfg, new Plan(false), before())).toEqual(['agent']);
    expect(build).toHaveBeenCalledTimes(2);
    expect(pins.rolledBack(cfg)).toEqual({});
  });

  test("by a timeout is the machine's too; failing twice is thrown, with nothing held", async () => {
    const timeout = new util.TimeoutExpired('docker build timed out after 3600 s');
    const build = spyOn(images, 'build').mockRejectedValueOnce(timeout).mockRejectedValueOnce(cancelled);
    expect(await rollout.build(cfg, new Plan(false), before()).catch((e: unknown) => e)).toBe(cancelled);
    expect(build).toHaveBeenCalledTimes(2);
    expect(pins.rolledBack(cfg)).toEqual({});
  });

  test('a hold made by a cancelled export is released, and one made by a failing step stays', () => {
    const git = pins.versions().builds.git;
    pins.holdBack(cfg, 'build:git', git, '2.0.0', 'build', cancelled.message);
    expect(pins.builds(cfg).git).toBe(git);
    pins.pruneRolledBack(cfg);
    expect(
      existsSync(pins.rolledBackPath(cfg)) ? JSON.parse(readFileSync(pins.rolledBackPath(cfg), 'utf8')) : {},
    ).toEqual({});
    pins.holdBack(cfg, 'build:git', git, '2.0.0', 'build', step.message);
    expect(pins.builds(cfg).git).toBe('2.0.0');
    pins.pruneRolledBack(cfg);
    expect(pins.builds(cfg).git).toBe('2.0.0');
  });
});

describe('the rollout', () => {
  const agent = (n: number): rollout.StackRow => [`agentlab-agent-a${n}`, 'agent', `a${n}`];
  const companion = (n: number): rollout.StackRow => [`agentlab-companion-c${n}`, 'companion', `c${n}`];
  const rows: rollout.StackRow[] = [
    ['agentlab-core', 'core', null],
    agent(1),
    agent(2),
    agent(3),
    companion(1),
    companion(2),
  ];

  test('deploys agents and companions a few at a time, everything else alone, in order', async () => {
    let active = 0;
    let most = 0;
    const order: string[] = [];
    spyOn(deploy, 'deploy').mockImplementation(async (_cfg, stack) => {
      order.push(`start ${stack}`);
      active += 1;
      most = Math.max(most, active);
      await Bun.sleep(5);
      active -= 1;
      order.push(`end ${stack}`);
      return true;
    });
    const timings = await rollout.deployStacks(
      cfg,
      rows,
      new Plan(false),
      () => false,
      2,
      () => Promise.resolve(),
    );
    expect(most).toBe(2);
    expect(order.slice(0, 2)).toEqual(['start agentlab-core', 'end agentlab-core']);
    expect(order.indexOf('start agentlab-agent-a3')).toBeGreaterThan(order.indexOf('end agentlab-agent-a1')); // the 3rd waits for a slot
    expect(order.indexOf('start agentlab-companion-c1')).toBeGreaterThan(order.indexOf('end agentlab-agent-a3'));
    expect(timings.map((t) => t.stack).toSorted()).toEqual(rows.map((r) => r[0]).toSorted());
  });

  test('a failure lets the ones running end, starts no more and is thrown', async () => {
    const started: string[] = [];
    spyOn(deploy, 'deploy').mockImplementation(async (_cfg, stack) => {
      started.push(stack);
      await Bun.sleep(5);
      if (stack === 'agentlab-agent-a1') throw new util.Failed('a1 did not come up');
      return true;
    });
    const error = await rollout
      .deployStacks(
        cfg,
        rows,
        new Plan(false),
        () => false,
        2,
        () => Promise.resolve(),
      )
      .catch((e: unknown) => e);
    expect((error as Error).message).toBe('a1 did not come up');
    expect(started).toEqual(['agentlab-core', 'agentlab-agent-a1', 'agentlab-agent-a2']);
  });

  test('the width follows the memory free and the pressure, one at a time without facts', () => {
    expect(rollout.batchWidth(20_000, 0)).toBe(3);
    expect(rollout.batchWidth(7_000, 0)).toBe(2);
    expect(rollout.batchWidth(2_000, 0)).toBe(1);
    expect(rollout.batchWidth(20_000, 25)).toBe(1);
  });
});
