import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { heavyTools, nextChange, sync, type Options } from '#agent-tools/src/features/toolbox/utils/shim-sync.ts';

const IMAGE = join(import.meta.dir, '..', '..', '..', '..', 'image');
const SHIM = join(IMAGE, 'throttle', 'shim');
const CASES = join(import.meta.dir, '..', 'fixtures', 'shim-expected.txt');

let dir = '';
let o: Options;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shims-'));
  o = {
    shims: join(dir, 'shims'),
    shim: SHIM,
    toolDirs: [join(dir, 'bin'), join(dir, 'later', 'bin')],
    settleMs: 0,
  };
  mkdirSync(o.shims);
  mkdirSync(join(dir, 'bin'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function tool(name: string, folder = join(dir, 'bin')): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), '#!/bin/sh\n');
  chmodSync(join(folder, name), 0o755);
}

test("the heavy tools are the shim's TOOLS line", () => {
  const tools = heavyTools(SHIM);
  expect(['npm', 'bun', 'turbo', 'nx', 'cargo', 'docker'].every((t) => tools.has(t))).toBe(true);
});

test('exactly the installed heavy tools get a shim; strays go, the git shim stays', () => {
  tool('bun');
  tool('cargo');
  writeFileSync(join(dir, 'bin', 'npm'), 'not executable');
  symlinkSync('../agent-throttle/shim', join(o.shims, 'pnpm')); // uninstalled since
  symlinkSync('../agent-git', join(o.shims, 'git'));
  writeFileSync(join(o.shims, 'leftover'), '');
  sync(new Set(['bun', 'cargo', 'npm', 'pnpm']), o);
  expect(readdirSync(o.shims).toSorted()).toEqual(['bun', 'cargo', 'git']);
  expect(readlinkSync(join(o.shims, 'bun'))).toBe('../agent-throttle/shim');
  expect(lstatSync(join(o.shims, 'git')).isSymbolicLink()).toBe(true);
  sync(new Set(['bun', 'cargo']), o); // again: nothing changes
  expect(readdirSync(o.shims).toSorted()).toEqual(['bun', 'cargo', 'git']);
});

test('a tool installed later, even in a folder that did not exist yet, is noticed', async () => {
  const next = nextChange(o);
  tool('bun', join(dir, 'later', 'bin'));
  await Promise.race([
    next.changed,
    Bun.sleep(3000).then(() => {
      throw new Error('no change seen');
    }),
  ]);
  next.close();
  sync(new Set(['bun']), o);
  expect(readdirSync(o.shims)).toEqual(['bun']);
});

// The shim stays a shell script; its classification must stay exactly as recorded ("heavy|light <command>").
test('the shim classifies each recorded command as before', () => {
  const lines = readFileSync(CASES, 'utf8')
    .split('\n')
    .filter((l) => l.includes(' '));
  const script = `. ${SHIM}; while read -r verdict rest; do set -- $rest; tool=$1; shift; is_heavy "$@" && got=heavy || got=light; [ "$got" = "$verdict" ] || echo "$verdict $rest -> $got"; done`;
  const p = Bun.spawnSync(['bash', '-c', script], { stdin: new TextEncoder().encode(`${lines.join('\n')}\n`) });
  expect(p.stdout.toString()).toBe('');
  expect(lines.length).toBeGreaterThan(20);
});
