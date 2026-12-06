// Which of our images an update builds, and that an update with nothing new builds none.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as images from '../src/images.ts';
import { needed } from '../src/images.ts';
import { PLAIN } from '../src/look.ts';
import * as pins from '../src/pins.ts';
import { Steps } from '../src/steps.ts';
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
      if (cmd[1] === 'run' && cmd.includes(images.CODE_INDEX_IN_IMAGE)) {
        return [0, `codebase-memory-mcp ${pins.codeIndexVersion(pins.versions().builds)}`];
      }
      return [0, ''];
    });
    return builds;
  }

  test('an agent image without the pinned codebase-memory-mcp fails its build, and its tag goes back to the image before', async () => {
    const cfg = resolve(BASE);
    spyOn(images, 'releaseName').mockReturnValue(RELEASE);
    const calls: string[][] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd);
      if (cmd[0] === 'git') return [0, 'a'.repeat(40)];
      if (cmd[1] === 'image' && cmd[2] === 'inspect') return cmd[4] === '{{.Id}}' ? [0, 'sha256:before\n'] : [0, ''];
      if (cmd[1] === 'run') return [0, 'codebase-memory-mcp 0.1.0'];
      return [0, ''];
    });
    const image = images.ref(cfg, 'agent');
    let error = '';
    try {
      await images.build(cfg, new Plan(false), ['agent'], true);
    } catch (e) {
      error = e instanceof util.Failed ? e.message : String(e);
    }
    expect(error).toContain(`${image} does not run codebase-memory-mcp ${pins.codeIndexVersion(pins.builds(cfg))}`);
    expect(error).toContain('codebase-memory-mcp 0.1.0');
    const verify = calls.find((c) => c[1] === 'run');
    expect(verify).toEqual([
      'docker',
      'run',
      '--rm',
      '--network',
      'none',
      '--entrypoint',
      images.CODE_INDEX_IN_IMAGE,
      image,
      '--version',
    ]);
    expect(calls.at(-1)).toEqual(['docker', 'tag', 'sha256:before', image]);
  });

  test('an agent image with the pinned codebase-memory-mcp builds; a missing one fails too', async () => {
    const cfg = resolve(BASE);
    spyOn(images, 'releaseName').mockReturnValue(RELEASE);
    docker(new Map());
    expect(await images.build(cfg, new Plan(false), ['agent'], true)).toEqual(['agent']);
    mock.restore();
    spyOn(images, 'releaseName').mockReturnValue(RELEASE);
    spyOn(util, 'run').mockImplementation((cmd) => (cmd[1] === 'run' ? [125, 'no such file'] : [0, '']));
    const error = await images.build(cfg, new Plan(false), ['agent'], true).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(util.Failed);
    expect((error as Error).message).toContain('missing or failed');
  });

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

  test('a build tells the running step which image it is on, of those it builds', async () => {
    const cfg = resolve(BASE);
    spyOn(images, 'releaseName').mockReturnValue(RELEASE);
    const names = images.needed(cfg);
    docker(new Map());
    util.OUT.json = false;
    const steps = new Steps(true, { tty: true, write: () => undefined, columns: () => 80, style: PLAIN });
    const seen: string[] = [];
    spyOn(steps, 'progress').mockImplementation((p) => seen.push(`${p.done}/${p.total} ${p.item ?? ''}`));
    await steps.run(
      'build images',
      () => images.build(cfg, new Plan(false), undefined, 'stale'),
      () => '',
    );
    steps.done('');
    expect(seen[0]).toBe(`0/${names.length} ${names[0]}`);
    expect(seen.at(-1)).toBe(`${names.length}/${names.length} ${names.at(-1)}`);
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

describe('pull', () => {
  test("Docker's pull stream counts the bytes of the layers it downloads, and keeps its error", () => {
    const p = new images.PullProgress();
    p.add({ status: 'Pulling fs layer', id: 'a' });
    p.add({ status: 'Already exists', id: 'b' });
    p.add({ status: 'Downloading', id: 'a', progressDetail: { current: 10, total: 100 } });
    p.add({ status: 'Downloading', id: 'c', progressDetail: { current: 5, total: 50 } });
    expect([p.done, p.total]).toEqual([15, 150]);
    p.add({ status: 'Download complete', id: 'a' });
    p.add({ status: 'Extracting', id: 'a', progressDetail: { current: 1, total: 100 } });
    expect([p.done, p.total]).toEqual([105, 150]);
    p.add({ error: 'manifest unknown' });
    expect(p.error).toBe('manifest unknown');
  });

  test('a reference splits into the name and the tag or digest the Engine API takes', () => {
    expect(images.splitRef('ghcr.io/example/agent:1.2')).toEqual(['ghcr.io/example/agent', '1.2']);
    expect(images.splitRef('localhost:5000/agent')).toEqual(['localhost:5000/agent', 'latest']);
    expect(images.splitRef('example/agent@sha256:abc')).toEqual(['example/agent', 'sha256:abc']);
  });

  test('without the Docker socket the pull goes through the CLI', async () => {
    const calls: string[][] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd);
      return [0, ''];
    });
    await images.pullOne('example/agent:1', 'agent', '/nonexistent/docker.sock');
    expect(calls).toEqual([['docker', 'pull', '-q', 'example/agent:1']]);
    mock.restore();
  });
});
