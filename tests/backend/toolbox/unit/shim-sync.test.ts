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
import { Effect } from 'effect';
import { SPOOL_DIR } from '@agentlab/platform/requests/spool';
import { ToolboxShimsService } from '#backend/src/features/toolbox/shims.service.ts';
import type { Options } from '#backend/src/features/toolbox/utils/shims.ts';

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
    buildTools: join(dir, 'builds', 'tools'),
    learned: join(dir, 'learned.json'),
    home: join(dir, 'home'),
    settleMs: 0,
    lookMs: 60_000,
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

const shims = () => Effect.runSync(ToolboxShimsService.make(o));

test("the heavy tools are the shim's TOOLS line", () => {
  const tools = Effect.runSync(shims().heavyTools);
  expect(['npm', 'bun', 'turbo', 'nx', 'cargo', 'docker'].every((t) => tools.has(t))).toBe(true);
});

test("a tool from the host's build list is shimmed too", () => {
  tool('ninja');
  mkdirSync(join(dir, 'builds'));
  writeFileSync(o.buildTools, 'ninja\nmissing\n../bad\n');
  Effect.runSync(shims().sync(new Set(['bun'])));
  expect(readdirSync(o.shims)).toEqual(['ninja']);
});

test('exactly the installed heavy tools get a shim; strays go, the git shim stays', () => {
  tool('bun');
  tool('cargo');
  writeFileSync(join(dir, 'bin', 'npm'), 'not executable');
  symlinkSync('../agent-throttle/shim', join(o.shims, 'pnpm')); // uninstalled since
  symlinkSync('../agent-git', join(o.shims, 'git'));
  writeFileSync(join(o.shims, 'leftover'), '');
  Effect.runSync(shims().sync(new Set(['bun', 'cargo', 'npm', 'pnpm'])));
  expect(readdirSync(o.shims).toSorted()).toEqual(['bun', 'cargo', 'git']);
  expect(readlinkSync(join(o.shims, 'bun'))).toBe('../agent-throttle/shim');
  expect(lstatSync(join(o.shims, 'git')).isSymbolicLink()).toBe(true);
  Effect.runSync(shims().sync(new Set(['bun', 'cargo']))); // again: nothing changes
  expect(readdirSync(o.shims).toSorted()).toEqual(['bun', 'cargo', 'git']);
});

test('a tool installed later, even in a folder that did not exist yet, is noticed', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* watching() {
        const changed = yield* shims().watching;
        tool('bun', join(dir, 'later', 'bin'));
        yield* changed.pipe(
          Effect.timeoutOrElse({ duration: 3000, orElse: () => Effect.die(new Error('no change seen')) }),
        );
      }),
    ),
  );
  Effect.runSync(shims().sync(new Set(['bun'])));
  expect(readdirSync(o.shims)).toEqual(['bun']);
});

test('a learned program is shimmed, also from a folder of its own, and loses its shim once forgotten', () => {
  tool('gizmo', join(o.home, '.gizmo', 'bin'));
  writeFileSync(o.learned, '["gizmo","nowhere","git"]');
  Effect.runSync(shims().sync(new Set()));
  expect(readdirSync(o.shims)).toEqual(['gizmo']);
  writeFileSync(o.learned, '[]');
  Effect.runSync(shims().sync(new Set()));
  expect(readdirSync(o.shims)).toEqual([]);
});

// The shim as it runs, with a fake queue: what it printed says whether the call was queued.
function call(args: string[], inside = false): string {
  const home = join(dir, 'home');
  const spool = join(home, SPOOL_DIR);
  mkdirSync(spool, { recursive: true });
  writeFileSync(join(spool, 'learned.json'), '["gizmo"]');
  tool('gizmo');
  writeFileSync(join(dir, 'bin', 'gizmo'), '#!/bin/sh\necho ran\n');
  const queue = join(dir, 'agent-throttle-run');
  writeFileSync(queue, '#!/bin/sh\necho queued\n');
  chmodSync(queue, 0o755);
  const shim = join(dir, 'gizmo');
  writeFileSync(shim, readFileSync(SHIM, 'utf8').replace('/usr/local/bin/agent-throttle-run', queue));
  chmodSync(shim, 0o755);
  // an admitted job above leaves pid-<leader> in the spool
  if (inside) writeFileSync(join(spool, `pid-${String(process.pid)}`), '');
  const env = { HOME: home, PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, AGENTLAB_BUILD_GATE: join(dir, 'none') };
  return Bun.spawnSync([shim, ...args], { env })
    .stdout.toString()
    .trim();
}

test("a learned program queues, its light calls pass, and one inside an admitted job isn't queued again", () => {
  expect(call(['check'])).toBe('queued');
  expect(call([])).toBe('queued');
  for (const light of [['--help'], ['--version'], ['-V'], ['version'], ['check', '--watch'], ['--watch=all'], ['lsp']])
    expect(call(light)).toBe('ran');
  expect(call(['check'], true)).toBe('ran');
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
