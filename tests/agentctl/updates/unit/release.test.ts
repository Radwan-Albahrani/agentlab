// The release folder's web app and marker: built once per change of what it is built from, else the last one's.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import * as release from '#agentctl/src/features/stacks/utils/release.ts';
import { Failed } from '#agentctl/src/utils/util.ts';
import { tempDir } from '../../support/helpers.ts';

let dir = '';
let done: () => void = () => undefined;

// A folder of a small workspace: the web app, the packages it is built from, and the hub that serves it.
function tree(name: string, edits: Record<string, string> = {}): string {
  const files: Record<string, string> = {
    'package.json': '{"workspaces":["apps/*","packages/*"]}',
    'bun.lock': 'lock',
    'bunfig.toml': '',
    'apps/web/package.json': '{"name":"@agentlab/web"}',
    'apps/agent-tools/package.json': '{"name":"@agentlab/agent-tools","dependencies":{"@agentlab/core":"workspace:*"}}',
    'apps/agent-tools/src/bin/agent-worker.ts': 'worker',
    'apps/web/src/main.tsx': 'web',
    'apps/hub/package.json': '{"name":"@agentlab/hub"}',
    'apps/hub/src/main.ts': 'hub',
    'packages/core/package.json': '{"name":"@agentlab/core"}',
    'packages/core/src/index.ts': 'core',
    'packages/ui/package.json': '{"name":"@agentlab/ui"}',
    'packages/ui/src/index.ts': 'ui',
    ...edits,
  };
  const root = join(dir, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

// A stand-in for bun: `install` does nothing, `--bun vite build` writes a bundle with one script over 1 KB.
function fakeBun(fails = false, commandsFail = false): string {
  const path = join(dir, `bun-${fails ? 'fails' : 'fake'}${commandsFail ? '-commands' : ''}`);
  const build = fails
    ? 'echo "vite: boom" >&2; exit 1'
    : 'mkdir -p dist && echo page > dist/index.html && head -c 3000 /dev/zero | tr "\\0" a > dist/app.js && echo x > dist/small.js';
  const commands = commandsFail
    ? 'echo "bundle: boom" >&2; exit 1'
    : 'mkdir -p "$2" && echo command > "$2/agent-worker" && echo map > "$2/agent-worker.map"';
  writeFileSync(
    path,
    `#!/bin/sh\ncase "$1" in\n  --bun) ${build} ;;\n  apps/agent-tools/src/build.ts) ${commands} ;;\nesac\nexit 0\n`,
    { mode: 0o755 },
  );
  return path;
}

beforeEach(() => {
  [dir, done] = tempDir();
});

afterEach(() => {
  done();
});

describe('the key of the web app', () => {
  test('it moves with the web sources, the lock and a manifest, and not with the hub', () => {
    const a = release.webKey(tree('a'));
    expect(release.webKey(tree('hub', { 'apps/hub/src/main.ts': 'hub 2' }))).toBe(a);
    expect(release.webKey(tree('web', { 'apps/web/src/main.tsx': 'web 2' }))).not.toBe(a);
    expect(release.webKey(tree('ui', { 'packages/ui/src/index.ts': 'ui 2' }))).not.toBe(a);
    expect(release.webKey(tree('lock', { 'bun.lock': 'lock 2' }))).not.toBe(a);
    expect(release.webKey(tree('manifest', { 'apps/hub/package.json': '{"name":"@agentlab/hub","x":1}' }))).not.toBe(a);
  });
});

describe('precompress', () => {
  test('a script, style or icon over 1 KB is gzipped beside itself, the rest is left alone', () => {
    const dist = join(dir, 'dist');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'assets', 'big.js'), 'a'.repeat(3000));
    writeFileSync(join(dist, 'assets', 'small.js'), 'a');
    writeFileSync(join(dist, 'big.png'), 'a'.repeat(3000));
    release.precompress(dist);
    expect(gunzipSync(readFileSync(join(dist, 'assets', 'big.js.gz'))).toString()).toBe('a'.repeat(3000));
    expect(
      readdirSync(dist, { recursive: true })
        .map(String)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(['assets', 'assets/big.js', 'assets/big.js.gz', 'assets/small.js', 'big.png']);
  });
});

describe('the web app of a release', () => {
  test('it is built once, and the marker says containers may mount the release', () => {
    const root = tree('r1');
    expect(release.finish(root, null, fakeBun())).toBe('web app built, 1 agent commands built');
    expect(readFileSync(join(root, release.STATIC, 'index.html'), 'utf8')).toBe('page\n');
    expect(existsSync(join(root, release.STATIC, 'app.js.gz'))).toBe(true);
    expect(existsSync(join(root, release.STATIC, 'small.js.gz'))).toBe(false);
    expect(release.mounted(root)).toBe(true);
    expect(release.agentsMounted(root)).toBe(true);
    expect(readFileSync(join(root, release.BIN, 'agent-worker'), 'utf8')).toBe('command\n');
    expect(existsSync(`${root}.web`)).toBe(false); // the scratch folder is gone
  });

  test('a release whose web inputs did not change takes the last one, built or not', () => {
    const first = tree('r1');
    release.finish(first, null, fakeBun());
    const second = tree('r2', { 'apps/hub/src/main.ts': 'hub 2' });
    expect(release.finish(second, first, fakeBun(true))).toBe('web app reused, 1 agent commands reused'); // a bun that fails never builds the web app
    expect(readFileSync(join(second, release.STATIC, 'index.html'), 'utf8')).toBe('page\n');
    expect(release.webKey(second)).toBe(readFileSync(join(second, release.WEB_KEY), 'utf8').trim());
  });

  test("the agent commands are the last release's when nothing they are bundled from changed", () => {
    const first = tree('r1');
    release.finish(first, null, fakeBun());
    // the hub changes, which the commands do not import: a bun that fails never bundles anything
    const second = tree('r2', { 'apps/hub/src/main.ts': 'hub 2' });
    release.finish(second, first, fakeBun(true, true));
    expect(readFileSync(join(second, release.BIN, 'agent-worker'), 'utf8')).toBe('command\n');
    expect(readFileSync(join(second, release.COMMANDS_KEY), 'utf8').trim()).toBe(release.commandsKey(second));
  });

  test('the agent commands are bundled again when their code, a package they import, the lock or Bun moved', () => {
    const first = tree('r1');
    release.finish(first, null, fakeBun());
    const key = release.commandsKey(first);
    expect(release.commandsKey(tree('code', { 'apps/agent-tools/src/bin/agent-worker.ts': 'worker 2' }))).not.toBe(key);
    expect(release.commandsKey(tree('core', { 'packages/core/src/index.ts': 'core 2' }))).not.toBe(key);
    expect(release.commandsKey(tree('lock', { 'bun.lock': 'lock 2' }))).not.toBe(key);
    expect(release.commandsKey(tree('bun', { '.bun-version': '1.9.9\n' }))).not.toBe(key);
    expect(release.commandsKey(tree('hub', { 'apps/hub/src/main.ts': 'hub 2' }))).toBe(key);
    const second = tree('r2', { 'packages/core/src/index.ts': 'core 2' });
    expect(release.finish(second, first, fakeBun())).toBe('web app built, 1 agent commands built');
    // a previous release with no commands (or none that were kept) builds them
    const third = tree('r3');
    expect(release.finish(third, tree('none'), fakeBun())).toBe('web app built, 1 agent commands built');
  });

  test('a release whose web inputs changed builds again', () => {
    const first = tree('r1');
    release.finish(first, null, fakeBun());
    const second = tree('r2', { 'apps/web/src/main.tsx': 'web 2' });
    expect(release.finish(second, first, fakeBun())).toBe('web app built, 1 agent commands reused'); // the web app is no part of them
  });

  test('a build that fails leaves no marker, no bundle and no scratch folder', () => {
    const root = tree('r1');
    expect(() => release.finish(root, null, fakeBun(true))).toThrow(Failed);
    expect(release.mounted(root)).toBe(false);
    expect(existsSync(join(root, release.STATIC))).toBe(false);
    expect(existsSync(`${root}.web`)).toBe(false);
  });

  test('a folder that is not a release is refused', () => {
    expect(() => release.finish(join(dir, 'nothing'), null, fakeBun())).toThrow('is not a release folder');
  });

  test('a release without the marker, or with another layout, is not mounted', () => {
    const root = tree('r1');
    expect(release.mounted(root)).toBe(false);
    writeFileSync(join(root, release.LAYOUT_FILE), '1\n');
    expect(release.mounted(root)).toBe(false);
    // layout 2 holds the services' code and the web app, 3 also the agents' commands
    writeFileSync(join(root, release.LAYOUT_FILE), '2\n');
    expect([release.mounted(root), release.agentsMounted(root)]).toEqual([true, false]);
    writeFileSync(join(root, release.LAYOUT_FILE), `${release.LAYOUT}\n`);
    expect([release.mounted(root), release.agentsMounted(root)]).toEqual([true, true]);
  });
});
