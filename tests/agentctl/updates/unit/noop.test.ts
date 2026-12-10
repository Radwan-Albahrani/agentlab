// An update that changes nothing: one look at the host answers every stack's question, and an apply that already saw
// the same inputs (and finds every stack running its images) is left out.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as deploy from '#agentctl/src/features/stacks/utils/deploy.ts';
import * as render from '#agentctl/src/features/stacks/utils/render.ts';
import * as safe from '#agentctl/src/features/updates/utils/safeupdate.ts';
import * as update from '#agentctl/src/features/updates/command.ts';
import * as util from '#agentctl/src/utils/util.ts';
import * as verified from '#agentctl/src/utils/verified.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

// each test has a data folder of its own: what an apply recorded must not reach the next test
let tmp = '';
let cleanup: () => void = () => undefined;
const RELEASES = safe.releases.dir;

beforeEach(() => {
  [tmp, cleanup] = tempDir('agentctl-noop-');
  quiet();
});
afterEach(() => {
  mock.restore();
  safe.releases.dir = RELEASES;
  cleanup();
});

interface Host {
  containers: { id: string; project: string; running?: boolean; ref: string; image: string }[];
  tags: Record<string, string>; // tag -> image id
}

// docker as it answers a look at the host: every call recorded
function docker(host: Host): string[][] {
  const calls: string[][] = [];
  spyOn(util, 'run').mockImplementation((cmd) => {
    calls.push(cmd);
    if (cmd[1] === 'ps') return [0, host.containers.map((c) => c.id).join('\n')];
    if (cmd[1] === 'inspect') {
      const rows = host.containers.map(
        (c) => `${c.id}\t${c.project}\t${String(c.running ?? true)}\t${c.ref}\t${c.image}`,
      );
      return [0, rows.join('\n')];
    }
    if (cmd[1] === 'image' && cmd[2] === 'ls') {
      return [
        0,
        Object.entries(host.tags)
          .map(([t, id]) => `${t}\t${id}`)
          .join('\n'),
      ];
    }
    return [1, ''];
  });
  return calls;
}

function cluster(): ReturnType<typeof resolve> {
  return resolve(BASE.replace('data = "/srv/agentlab"', `data = "${tmp}/data"`));
}

// Every stack of the cluster marked deployed with the file it renders now
function deployed(cfg: ReturnType<typeof resolve>): string[] {
  const files = render.allFiles(cfg);
  const names = [...render.stacks(cfg)].map(([name]) => name);
  for (const name of names) {
    mkdirSync(deploy.stackFolder(cfg, name), { recursive: true });
    deploy.markDeployed(cfg, name, files.get(`compose/${name}/docker-compose.yml`) ?? '');
  }
  return names;
}

describe('observing', () => {
  test('the stacks are answered from one look: three docker calls however many stacks and containers', () => {
    const cfg = cluster();
    const names = deployed(cfg);
    const files = render.allFiles(cfg);
    const [first = '', second = '', third = ''] = names;
    const calls = docker({
      containers: [
        { id: 'c1', project: deploy.project(cfg, first), ref: 'a:1', image: 'sha256:a' },
        { id: 'c2', project: deploy.project(cfg, second), ref: 'b:1', image: 'sha256:old' },
      ],
      tags: { 'a:1': 'sha256:a', 'b:1': 'sha256:new' },
    });
    const why = (name: string): string =>
      deploy.whyDeploy(cfg, name, files.get(`compose/${name}/docker-compose.yml`) ?? '').kind;
    return deploy.observing(() => {
      expect([first, second, third].map(why)).toEqual(['current', 'newer', 'stopped']);
      expect(calls.map((c) => c.slice(0, 3).join(' '))).toEqual([
        'docker ps -aq',
        'docker inspect -f',
        'docker image ls',
      ]);
      return Promise.resolve();
    });
  });

  test('a container whose tag Docker does not list is asked about on its own, as before', () => {
    const cfg = cluster();
    const [name = ''] = deployed(cfg);
    const calls = docker({
      containers: [{ id: 'c1', project: deploy.project(cfg, name), ref: 'gone:1', image: 'sha256:a' }],
      tags: {},
    });
    const text = render.allFiles(cfg).get(`compose/${name}/docker-compose.yml`) ?? '';
    return deploy.observing(() => {
      deploy.whyDeploy(cfg, name, text);
      expect(calls.some((c) => c[1] === 'inspect' && c.at(-1) === 'c1')).toBe(true);
      return Promise.resolve();
    });
  });
});

describe('an apply that already saw the same inputs', () => {
  const sameKey = (cfg: ReturnType<typeof resolve>): string => update.applyKey(cfg, `${tmp}/cluster.toml`);

  // a release of its own, as the host has one: apply's key reads the code of the release it is running from
  beforeEach(() => {
    const current = join(tmp, 'releases', 'current');
    mkdirSync(join(current, 'apps/agentctl/src/features/apply'), { recursive: true });
    writeFileSync(join(current, 'package.json'), '{"workspaces":["apps/*"]}');
    writeFileSync(join(current, 'apps/agentctl/package.json'), '{"name":"@agentlab/agentctl"}');
    writeFileSync(join(current, 'apps/agentctl/src/features/apply/command.ts'), 'export const a = 1;');
    safe.releases.dir = join(tmp, 'releases');
  });

  function running(cfg: ReturnType<typeof resolve>, names: string[]): void {
    docker({
      containers: names.map((n, i) => ({
        id: `c${i}`,
        project: deploy.project(cfg, n),
        ref: 'x:1',
        image: 'sha256:x',
      })),
      tags: { 'x:1': 'sha256:x' },
    });
  }

  test('is left out while every stack runs its images, for a day at most', async () => {
    const cfg = cluster();
    const names = deployed(cfg);
    running(cfg, names);
    const key = sameKey(cfg);
    expect(await update.unchanged(cfg, key)).toBe(false); // never applied
    verified.record(cfg, 'apply', key);
    expect(await update.unchanged(cfg, key)).toBe(true);
    expect(verified.fresh(cfg, 'apply', key, util.clock.now() + verified.MAX_AGE_S + 1)).toBe(false);
  });

  test('is the same for a release that changed only what apply does not run, and not for one that changed what it does', () => {
    const cfg = cluster();
    const rel = `${tmp}/releases`;
    const write = (path: string, text: string): void => {
      mkdirSync(join(rel, 'current', path, '..'), { recursive: true });
      writeFileSync(join(rel, 'current', path), text);
    };
    const src = 'apps/agentctl/src';
    write('package.json', '{"workspaces":["apps/*","packages/*"]}');
    write('apps/agentctl/package.json', '{"name":"@agentlab/agentctl"}');
    write('packages/core/package.json', '{"name":"@agentlab/core"}');
    write('apps/backend/package.json', '{"name":"@agentlab/backend"}');
    write(`${src}/features/apply/command.ts`, `import '../../utils/a.ts';\nimport '@agentlab/core/src/c.ts';`);
    write(`${src}/utils/a.ts`, 'export const a = 1;');
    write(`${src}/features/updates/command.ts`, `import '../apply/command.ts';\nexport const u = 1;`); // runs apply, apply never runs it
    write(`${src}/features/updates/utils/reload.ts`, 'export const r = 1;'); // an update's own step
    write(`${src}/features/companions/utils/template.ts`, 'export const t = 1;'); // and another
    write('packages/core/src/c.ts', 'export const c = 1;');
    write('apps/backend/src/h.ts', 'export const h = 1;');
    safe.releases.dir = rel;
    const before = sameKey(cfg);
    for (const [path, text] of [
      ['apps/backend/src/h.ts', 'export const h = 2;'],
      [`${src}/features/updates/command.ts`, `import '../apply/command.ts';\nexport const u = 2;`],
      [`${src}/features/updates/utils/reload.ts`, 'export const r = 2;'],
      [`${src}/features/companions/utils/template.ts`, 'export const t = 2;'],
    ] as const) {
      write(path, text);
      expect(sameKey(cfg)).toBe(before);
    }
    write(`${src}/utils/a.ts`, 'export const a = 2;');
    const withA = sameKey(cfg);
    expect(withA).not.toBe(before); // apply imports it
    write('packages/core/src/c.ts', 'export const c = 2;');
    expect(sameKey(cfg)).not.toBe(withA); // and this one of a package
  });

  test('is not left out when a stack is not running, or an input changed', async () => {
    const cfg = cluster();
    const names = deployed(cfg);
    running(cfg, names.slice(1));
    const key = sameKey(cfg);
    verified.record(cfg, 'apply', key);
    expect(await update.unchanged(cfg, key)).toBe(false); // the first stack has no container
    cfg.name = 'another'; // the render changes
    expect(sameKey(cfg)).not.toBe(key);
  });
});
