// Third-party pins (versions.json) and what breaks them: a held version runs its previous one, a stack whose pinned
// image doesn't come up is rolled back with its data put back, and the agent image's build pins are held as a whole.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { Failed, OUT, Plan, TimeoutExpired, Util, type UtilApi } from '#agentctl/src/core/util.ts';
import { edge } from '#agentctl/src/core/utils/edge.ts';
import * as deps from '#agentctl/src/features/deps/utils/deps.ts';
import {
  deploy as stackFiles,
  images as imageNames,
  pins as pinNames,
  render as renderNames,
} from '#agentctl/src/features/stacks/index.ts';
import { SNAPSHOT, composeImages } from '#agentctl/src/features/updates/utils/rollout.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith, type Answer } from '#tests/agentctl/support/layers.ts';
import { stacksOver, updatesWith, type UpdatesParts } from '#tests/agentctl/support/updates.ts';

let dir = '';
let done: () => void = () => undefined;
let cfg: Cluster;

beforeEach(() => {
  [dir, done] = tempDir();
  cfg = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${dir}"`));
  quiet();
});
afterEach(() => {
  done();
});

const realUtil = Util.make();
const realRun: UtilApi['run'] = (cmd, opts) => realUtil.run(cmd, opts);
const FILES = pinNames.versions().images.filebrowser;
const OLDER = 'gtstef/filebrowser:2.0.1-stable';

interface Host {
  ran: string[][];
  util: UtilApi;
  plan: Plan;
  rollout: ReturnType<typeof updatesWith>['rollout'];
  pins: ReturnType<typeof stacksOver>['pins'];
}

// the rollout over the real pins and files of this test's folder, its docker commands answered by `docker`, and the
// stacks' calls it names; every command goes through the fake host, never the real one
function host(docker: (cmd: string[]) => Answer = () => undefined, parts: UpdatesParts = {}): Host {
  const ran: string[][] = [];
  const answer = fakeRun((cmd) => docker(cmd), ran);
  const util = utilWith({
    run: (cmd, opts) => (cmd[0] === 'docker' ? answer(cmd, opts) : realRun(cmd, opts)),
    sleep: () => Effect.void,
    ...parts.util,
  });
  const real = stacksOver(util);
  const { rollout } = updatesWith({
    ...parts,
    util,
    pins: real.pins,
    images: { ...real.images, ...parts.images },
  });
  return { ran, util, plan: new Plan(false, util), rollout, pins: real.pins };
}

const builds = (h: Host) => edge.sync(h.pins.builds(cfg));
const held = (h: Host) => edge.sync(h.pins.rolledBack(cfg));
const OLD_NODE = 'node:26.12.0-bookworm';

describe('pins', () => {
  test('a held version runs its previous one, only while the pin still names it', () => {
    const { pins } = host();
    expect(edge.sync(pins.image(cfg, 'filebrowser'))).toBe(FILES);
    edge.sync(pins.holdBack(cfg, 'image:filebrowser', FILES, OLDER, 'deploy', 'it crashed'));
    expect(edge.sync(pins.image(cfg, 'filebrowser'))).toBe(OLDER);
    expect(deps.line(deps.read(cfg))).toBe(`held: filebrowser@${deps.shortVersion(FILES)} (deploy)`);
    edge.sync(pins.holdBack(cfg, 'image:filebrowser', 'gtstef/filebrowser:1.9.0-stable', OLDER, 'deploy', 'old news'));
    expect(edge.sync(pins.image(cfg, 'filebrowser'))).toBe(FILES); // the pin moved past what was held
    expect(deps.read(cfg).held).toEqual([]);
    edge.sync(pins.pruneRolledBack(cfg));
    expect(edge.sync(pins.rolledBack(cfg))).toEqual({});
  });

  test('build pins as the Dockerfile takes them; a held one builds on the version before', () => {
    const h = host();
    const args = pinNames.buildArgs(builds(h));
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
    const before = { ...builds(h), node: OLD_NODE };
    expect(edge.sync(h.rollout.holdBuilds(cfg, before, 'build', 'apt failed'))).toEqual([
      `node ${pinNames.versions().builds.node}`,
    ]);
    expect(builds(h).node).toBe(OLD_NODE);
    expect(builds(h).git).toBe(pinNames.versions().builds.git);
  });

  test('an agent image build stopped for time holds no build pins: it is rethrown, not built again', async () => {
    let calls = 0;
    const h = host(undefined, {
      images: {
        build: () => {
          calls++;
          return Effect.fail(new TimeoutExpired('docker build timed out'));
        },
      },
    });
    const before = { ...builds(h), node: OLD_NODE };
    const error = await edge.promise(h.rollout.build(cfg, h.plan, before)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TimeoutExpired);
    expect(calls).toBe(1);
    expect(builds(h).node).toBe(pinNames.versions().builds.node);
    expect(held(h)).toEqual({});
  });

  const step = new Failed(
    'docker build failed (1): ERROR: failed to solve: process "/bin/sh -c make" did not complete successfully: exit code: 2',
  );
  const cancelled = new Failed(
    'docker build failed (1): #57 [stage-5 31/31] WORKDIR /workspace\n#57 DONE 0.3s\n#58 exporting layers 61.9s done\n#58 CANCELED\nERROR: failed to build: failed to solve: Canceled: context canceled',
  );

  // a build that answers each of its runs from `answers`, the last one for every run after
  function building(...answers: (Failed | string[])[]) {
    let calls = 0;
    const parts: UpdatesParts = {
      images: {
        build: () => {
          const answer = answers[Math.min(calls++, answers.length - 1)] ?? [];
          return Array.isArray(answer) ? Effect.succeed(answer as never) : Effect.fail(answer);
        },
      },
    };
    return { parts, calls: () => calls };
  }

  test('only a Dockerfile step that failed blames the build pins, never a build cancelled on its way', () => {
    expect(pinNames.buildBlamesPins(step.message)).toBe(true);
    expect(pinNames.buildBlamesPins('ERROR: failed to solve: failed to resolve source metadata for node:99')).toBe(
      true,
    );
    expect(pinNames.buildBlamesPins(cancelled.message)).toBe(false);
    expect(pinNames.buildBlamesPins('docker build failed (1): connection reset by peer')).toBe(false);
    // a step that failed in a build that was cancelled too is the cancel's doing
    expect(pinNames.buildBlamesPins(`${step.message}\n#9 CANCELED`)).toBe(false);
  });

  test('a build cancelled at its export holds nothing and runs once more, from its cache', async () => {
    const b = building(cancelled, ['agent']);
    const h = host(undefined, b.parts);
    const before = { ...builds(h), node: OLD_NODE };
    expect(await edge.promise(h.rollout.build(cfg, h.plan, before))).toEqual(['agent']);
    expect(b.calls()).toBe(2);
    expect(builds(h).node).toBe(pinNames.versions().builds.node);
    expect(held(h)).toEqual({});
  });

  test('a build cancelled twice is thrown, still holding nothing', async () => {
    const b = building(cancelled);
    const h = host(undefined, b.parts);
    const before = { ...builds(h), node: OLD_NODE };
    expect(await edge.promise(h.rollout.build(cfg, h.plan, before)).catch((e: unknown) => e)).toBe(cancelled);
    expect(b.calls()).toBe(2);
    expect(held(h)).toEqual({});
  });

  test('a build whose step failed holds the pins that moved and builds on the ones before', async () => {
    const b = building(step, ['agent']);
    const h = host(undefined, b.parts);
    const before = { ...builds(h), node: OLD_NODE };
    expect(await edge.promise(h.rollout.build(cfg, h.plan, before))).toEqual(['agent']);
    expect(b.calls()).toBe(2);
    expect(builds(h).node).toBe(OLD_NODE);
  });

  test('a hold an earlier update made by a cancelled export is released, one a failing step made stays', () => {
    const { pins } = host();
    const git = pinNames.versions().builds.git;
    edge.sync(pins.holdBack(cfg, 'build:git', git, '2.0.0', 'build', cancelled.message));
    expect(edge.sync(pins.builds(cfg)).git).toBe('2.0.0');
    edge.sync(pins.pruneRolledBack(cfg));
    expect(edge.sync(pins.builds(cfg)).git).toBe(git);
    edge.sync(pins.holdBack(cfg, 'build:git', git, '2.0.0', 'build', step.message));
    edge.sync(pins.pruneRolledBack(cfg));
    expect(edge.sync(pins.builds(cfg)).git).toBe('2.0.0');
  });

  test("a failed update takes the agent image back, but holds its build pins only when agents weren't healthy", async () => {
    let state: [string, string] = ['healthy', ''];
    const deployed: string[] = [];
    const h = host(undefined, {
      deploy: {
        deploy: (_c, stack) => {
          deployed.push(stack);
          return Effect.succeed(true);
        },
      },
      health: { state: () => Effect.succeed(state as never) },
    });
    const before = { ...builds(h), node: OLD_NODE };
    // a companion failed to come up: the agents are fine, nothing is held
    expect(await edge.promise(h.rollout.rollBackAgentImage(cfg, h.plan, before, 'companion failed'))).toEqual([]);
    expect(h.ran.filter((c) => c[1] === 'tag')).toHaveLength(1);
    expect(deployed).toEqual([]);
    expect(builds(h).node).toBe(pinNames.versions().builds.node);
    // an agent that isn't healthy blames the image: held, and the agent deployed again on the one before
    state = ['unhealthy', 'exited'];
    expect(await edge.promise(h.rollout.rollBackAgentImage(cfg, h.plan, before, 'agents down'))).toEqual([
      `node ${pinNames.versions().builds.node}`,
    ]);
    expect(deployed).toHaveLength(cfg.agents.filter((a) => !a.image).length);
  });

  test('which pin an image belongs to, by registry and repository', () => {
    const { pins } = host();
    const of = (ref: string) => edge.sync(pins.pinOf(ref));
    expect(of('gtstef/filebrowser:9.9.9-stable')).toBe('filebrowser');
    expect(of('docker.io/library/traefik:v9.0.0')).toBeUndefined(); // written another way: not ours to judge
    expect(of('traefik:v9.0.0')).toBe('traefik');
    expect(of('agentlab/agent:latest')).toBeUndefined();
  });

  test('the image refresh week is ISO', () => {
    expect(imageNames.refreshWeek(new Date('2026-12-03T12:00:00Z'))).toBe('2026-W49');
    expect(imageNames.refreshWeek(new Date('2027-01-01T12:00:00Z'))).toBe('2026-W53');
    expect(imageNames.refreshWeek(new Date('2027-01-04T12:00:00Z'))).toBe('2027-W01');
  });
});

test('images of a rendered compose file, by service', () => {
  const text =
    'name: x\nservices:\n  agent:\n    image: "agentlab/agent:latest"\n  files:\n    restart: no\n    image: "gtstef/filebrowser:2.1.0-stable"\nnetworks:\n  a:\n    image: "nope"\n';
  expect([...composeImages(text)]).toEqual([
    ['agent', 'agentlab/agent:latest'],
    ['files', 'gtstef/filebrowser:2.1.0-stable'],
  ]);
});

describe('a Files app update that breaks', () => {
  const stack = 'agentlab-agent-sara';
  let deployed: string[];
  let state: [string, string];
  let restarts: string;

  function broken(): Host {
    return host(
      (cmd) => {
        const f = cmd.at(-2) ?? '';
        if (f.includes('Config.Image')) return [0, cmd.at(-1) === 'files-cid' ? OLDER : 'agentlab/agent:latest'];
        if (f.includes('RestartCount')) return [0, restarts];
        if (cmd[1] === 'logs') return [0, 'panic: config: unknown key'];
        return undefined;
      },
      {
        deploy: {
          containers: (_c, _s, service) => Effect.succeed([`${service ?? 'any'}-cid`]),
          whyDeploy: () => Effect.succeed(new stackFiles.Reason('changed')),
          deploy: (_c, s) => {
            deployed.push(s);
            if (deployed.length === 1) writeFileSync(join(data(), 'database.db'), 'migrated by the new version');
            return Effect.succeed(true);
          },
        },
        health: { serviceState: () => Effect.succeed(state as never) },
        render: {
          allFiles: () =>
            Effect.sync(
              () =>
                new Map([
                  [
                    `compose/${stack}/docker-compose.yml`,
                    `services:\n  agent:\n    image: "agentlab/agent:latest"\n  files:\n    image: "${pinNames.image(cfg, 'filebrowser')}"\n`,
                  ],
                ]),
            ),
        },
      },
    );
  }

  const data = () => renderNames.filesData(cfg, cfg.agents[0] as Cluster['agents'][number]);

  beforeEach(() => {
    deployed = [];
    state = ['restarting', 'exit 1'];
    restarts = '4';
    const compose = stackFiles.composeFile(cfg, stack);
    mkdirSync(join(compose, '..'), { recursive: true });
    writeFileSync(
      compose,
      `services:\n  agent:\n    image: "agentlab/agent:latest"\n  files:\n    image: "${FILES}"\n`,
    );
    mkdirSync(data(), { recursive: true });
    writeFileSync(join(data(), 'database.db'), 'before');
  });

  test('is rolled back: the version before runs on its data as it was, and the new one is held', async () => {
    const h = broken();
    expect(await edge.promise(h.rollout.deployStack(cfg, stack, 'agent', 'sara', h.plan))).toBe(true);
    expect(deployed).toEqual([stack, stack]);
    expect(held(h)['image:filebrowser']).toMatchObject({ version: FILES, previous: OLDER, check: 'deploy' });
    expect(held(h)['image:filebrowser']?.log).toContain('panic: config: unknown key');
    expect(readFileSync(stackFiles.composeFile(cfg, stack), 'utf8')).toContain(OLDER);
    expect(readFileSync(join(data(), 'database.db'), 'utf8')).toBe('before'); // the migration undone
    expect(existsSync(`${data()}${SNAPSHOT}`)).toBe(false);
    expect(OUT.warnings.join(' ')).toContain('rolled back to');
  });

  test('that comes up and stays up is kept, its snapshot dropped', async () => {
    state = ['running', ''];
    restarts = '0';
    const h = broken();
    await edge.promise(h.rollout.deployStack(cfg, stack, 'agent', 'sara', h.plan));
    expect(deployed).toEqual([stack]);
    expect(held(h)).toEqual({});
    expect(existsSync(`${data()}${SNAPSHOT}`)).toBe(false);
  });
});
