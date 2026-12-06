// Which of our images an update builds, and that an update with nothing new builds none.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as images from '../src/images.ts';
import { needed } from '../src/images.ts';
import * as util from '../src/util.ts';
import { Plan } from '../src/util.ts';
import { BASE, quiet, resolve } from './helpers.ts';

describe('needed', () => {
  test("a companion gets the channels image built: it talks through its person's channels service", () => {
    const cfg = resolve(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);
    expect(cfg.channels).toEqual([]);
    expect(needed(cfg)).toContain('channels');
  });

  test('without companions there is no channels image to build', () => {
    expect(needed(resolve(BASE))).not.toContain('channels');
  });
});

describe('build when stale', () => {
  const RELEASE = `${'a'.repeat(40)}-none`;

  beforeEach(() => {
    quiet();
  });
  afterEach(() => {
    mock.restore();
  });

  // docker as the host has it: images labelled with what they were built from; every build recorded
  function docker(labels: Map<string, string>): string[][] {
    const builds: string[][] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd[0] === 'git') return [0, cmd.includes('status') ? '' : 'a'.repeat(40)];
      if (cmd[1] === 'image' && cmd[2] === 'inspect') {
        const image = cmd.at(-1) ?? '';
        const format = cmd[4] ?? '';
        if (!labels.has(image) && !image.startsWith('agentlab/valkey')) return [1, 'no such image'];
        return [0, format.includes(images.SOURCE_LABEL) ? (labels.get(image) ?? '') : ''];
      }
      if (cmd[1] === 'build') builds.push(cmd);
      return [0, ''];
    });
    return builds;
  }

  test('an image built from this release with the same arguments is not built again; one from another is', async () => {
    const cfg = resolve(BASE);
    spyOn(images, 'releaseName').mockReturnValue(RELEASE);
    const labels = new Map<string, string>();
    let builds = docker(labels);
    const built = await images.build(cfg, new Plan(false), undefined, 'stale');
    expect(built).toEqual(images.needed(cfg));
    // each build carries its label: the next update finds them current
    for (const b of builds) {
      const image = b[b.indexOf('-t') + 1] ?? '';
      const label = b.find((a) => a.startsWith(`${images.SOURCE_LABEL}=`)) ?? '';
      labels.set(image, label.slice(images.SOURCE_LABEL.length + 1));
    }
    mock.restore();
    spyOn(images, 'releaseName').mockReturnValue(RELEASE);
    builds = docker(labels);
    expect(await images.build(cfg, new Plan(false), undefined, 'stale')).toEqual([]);
    expect(builds).toEqual([]);
    expect(images.stale(cfg)).toEqual([]);

    // a new commit (another release): every image builds again
    mock.restore();
    spyOn(images, 'releaseName').mockReturnValue(`${'b'.repeat(40)}-none`);
    builds = docker(labels);
    expect(await images.build(cfg, new Plan(false), undefined, 'stale')).toEqual(images.needed(cfg));
  });

  test('a checkout with changes has no release name, so its images always build', () => {
    spyOn(util, 'run').mockImplementation((cmd) => [0, cmd.includes('status') ? ' M src/x.ts' : 'a'.repeat(40)]);
    expect(images.releaseName('/nonexistent-checkout')).toBeNull();
    expect(images.releaseName(process.cwd())).toBeNull();
  });

  test('the key changes with any build argument, so new build pins or Bun rebuild', () => {
    const one = images.sourceKey(RELEASE, 'agent', ['--build-arg', 'GIT_VERSION=2.50.1']);
    expect(images.sourceKey(RELEASE, 'agent', ['--build-arg', 'GIT_VERSION=2.50.1'])).toBe(one);
    expect(images.sourceKey(RELEASE, 'agent', ['--build-arg', 'GIT_VERSION=2.56.1'])).not.toBe(one);
    expect(images.sourceKey(RELEASE, 'hub', ['--build-arg', 'GIT_VERSION=2.50.1'])).not.toBe(one);
  });
});
