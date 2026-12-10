// Third-party pins (versions.json) and what breaks them: a held version runs its previous one, a stack whose pinned
// image doesn't come up is rolled back with its data put back, and the agent image's build pins are held as a whole.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '#agentctl/src/utils/config.ts';
import * as deploy from '#agentctl/src/features/stacks/utils/deploy.ts';
import * as deps from '#agentctl/src/features/deps/utils/deps.ts';
import * as health from '#agentctl/src/features/stacks/utils/health.ts';
import * as images from '#agentctl/src/features/stacks/utils/images.ts';
import * as pins from '#agentctl/src/features/stacks/utils/pins.ts';
import * as render from '#agentctl/src/features/stacks/utils/render.ts';
import * as rollout from '#agentctl/src/features/updates/utils/rollout.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { Plan } from '#agentctl/src/utils/util.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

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
      'RTK_VERSION',
      'RTK_SHA256',
    ]);
    expect(args['PCTX_SHA256']).toMatch(/^[0-9a-f]{64}$/);
    expect(args['CBM_SHA256']).toMatch(/^[0-9a-f]{64}$/);
    expect(args['RTK_SHA256']).toMatch(/^[0-9a-f]{64}$/);
    const before = { ...pins.builds(cfg), node: 'node:26.12.0-bookworm' };
    expect(rollout.holdBuilds(cfg, before, 'build', 'apt failed')).toEqual([`node ${pins.versions().builds.node}`]);
    expect(pins.builds(cfg).node).toBe('node:26.12.0-bookworm');
    expect(pins.builds(cfg).git).toBe(pins.versions().builds.git);
  });

  test('an agent image build stopped for time holds no build pins: it is rethrown, not built again', async () => {
    const before = { ...pins.builds(cfg), node: 'node:26.12.0-bookworm' };
    const built = spyOn(images, 'build').mockRejectedValue(new util.TimeoutExpired('docker build timed out'));
    const error = await rollout.build(cfg, new Plan(false), before).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(util.TimeoutExpired);
    expect(built).toHaveBeenCalledTimes(1);
    expect(pins.builds(cfg).node).toBe(pins.versions().builds.node);
    expect(pins.rolledBack(cfg)).toEqual({});
  });

  const step = new util.Failed(
    'docker build failed (1): ERROR: failed to solve: process "/bin/sh -c make" did not complete successfully: exit code: 2',
  );
  const cancelled = new util.Failed(
    'docker build failed (1): #57 [stage-5 31/31] WORKDIR /workspace\n#57 DONE 0.3s\n#58 exporting layers 61.9s done\n#58 CANCELED\nERROR: failed to build: failed to solve: Canceled: context canceled',
  );

  test('only a Dockerfile step that failed blames the build pins, never a build cancelled on its way', () => {
    expect(pins.buildBlamesPins(step.message)).toBe(true);
    expect(pins.buildBlamesPins('ERROR: failed to solve: failed to resolve source metadata for node:99')).toBe(true);
    expect(pins.buildBlamesPins(cancelled.message)).toBe(false);
    expect(pins.buildBlamesPins('docker build failed (1): connection reset by peer')).toBe(false);
    // a step that failed in a build that was cancelled too is the cancel's doing
    expect(pins.buildBlamesPins(`${step.message}\n#9 CANCELED`)).toBe(false);
  });

  test('a build cancelled at its export holds nothing and runs once more, from its cache', async () => {
    const before = { ...pins.builds(cfg), node: 'node:26.12.0-bookworm' };
    const built = spyOn(images, 'build').mockRejectedValueOnce(cancelled).mockResolvedValueOnce(['agent']);
    expect(await rollout.build(cfg, new Plan(false), before)).toEqual(['agent']);
    expect(built).toHaveBeenCalledTimes(2);
    expect(pins.builds(cfg).node).toBe(pins.versions().builds.node);
    expect(pins.rolledBack(cfg)).toEqual({});
  });

  test('a build cancelled twice is thrown, still holding nothing', async () => {
    const before = { ...pins.builds(cfg), node: 'node:26.12.0-bookworm' };
    const built = spyOn(images, 'build').mockRejectedValue(cancelled);
    expect(await rollout.build(cfg, new Plan(false), before).catch((e: unknown) => e)).toBe(cancelled);
    expect(built).toHaveBeenCalledTimes(2);
    expect(pins.rolledBack(cfg)).toEqual({});
  });

  test('a build whose step failed holds the pins that moved and builds on the ones before', async () => {
    const before = { ...pins.builds(cfg), node: 'node:26.12.0-bookworm' };
    const built = spyOn(images, 'build').mockRejectedValueOnce(step).mockResolvedValueOnce(['agent']);
    expect(await rollout.build(cfg, new Plan(false), before)).toEqual(['agent']);
    expect(built).toHaveBeenCalledTimes(2);
    expect(pins.builds(cfg).node).toBe('node:26.12.0-bookworm');
  });

  test('a hold an earlier update made by a cancelled export is released, one a failing step made stays', () => {
    const git = pins.versions().builds.git;
    pins.holdBack(cfg, 'build:git', git, '2.0.0', 'build', cancelled.message);
    expect(pins.builds(cfg).git).toBe('2.0.0');
    pins.pruneRolledBack(cfg);
    expect(pins.builds(cfg).git).toBe(git);
    pins.holdBack(cfg, 'build:git', git, '2.0.0', 'build', step.message);
    pins.pruneRolledBack(cfg);
    expect(pins.builds(cfg).git).toBe('2.0.0');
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
