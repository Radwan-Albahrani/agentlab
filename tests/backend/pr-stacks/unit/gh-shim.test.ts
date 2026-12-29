// The gh shim: gh's own output and exit code, and agent-pr-stack run only after a pull request was opened.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SHIM = join(import.meta.dir, '../../../../image/agent-gh');
const URL = 'https://github.com/acme/api/pull/62';

let dir = '';

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gh-shim-'));
  mkdirSync(join(dir, 'shims'));
  mkdirSync(join(dir, 'bin'));
  copyFileSync(SHIM, join(dir, 'shims', 'gh'));
  chmodSync(join(dir, 'shims', 'gh'), 0o755);
  executable(
    join(dir, 'bin', 'gh'),
    `echo "$@" >>"${dir}/gh.log"\nprintf 'Creating\\n' >&2\nprintf '%s\\n' "$SAYS"\nexit "$CODE"`,
  );
  executable(join(dir, 'stack'), `echo "$@" >>"${dir}/stack.log"\necho 'agentlab: stacked'\nexit 1`);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function gh(args: string[], says = URL, code = 0) {
  const ran = Bun.spawnSync(['gh', ...args], {
    env: {
      PATH: `${join(dir, 'shims')}:${join(dir, 'bin')}:/usr/bin:/bin`,
      AGENT_PR_STACK: join(dir, 'stack'),
      SAYS: says,
      CODE: String(code),
    },
  });
  return { code: ran.exitCode, stdout: ran.stdout.toString(), stderr: ran.stderr.toString() };
}

const log = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim() : '');

test("a created pull request: stdout and exit code are gh's, the note goes to stderr", () => {
  const ran = gh(['pr', 'create', '--fill']);
  expect(ran).toEqual({ code: 0, stdout: `${URL}\n`, stderr: 'Creating\nagentlab: stacked\n' });
  expect(log('stack.log')).toBe(`--url ${URL}`);
  expect(log('gh.log')).toBe('pr create --fill');
});

test('the alias and a leading -R count too', () => {
  gh(['pr', 'new', '-t', 'x']);
  gh(['-R', 'acme/api', 'pr', 'create']);
  gh(['pr', '--repo=acme/api', 'create']);
  expect(log('stack.log').split('\n')).toHaveLength(3);
});

test('a failed create keeps its exit code and stacks nothing', () => {
  const ran = gh(['pr', 'create'], 'a pull request already exists', 1);
  expect(ran.code).toBe(1);
  expect(ran.stdout).toBe('a pull request already exists\n');
  expect(log('stack.log')).toBe('');
});

test('every other command is the real gh alone', () => {
  for (const args of [
    ['pr', 'view', '62'],
    ['pr', 'create', '--web'],
    ['pr', 'create', '--dry-run'],
    ['pr', 'create', '-h'],
    ['stack', 'view'],
  ])
    expect(gh(args, URL, 3)).toEqual({ code: 3, stdout: `${URL}\n`, stderr: 'Creating\n' });
  expect(log('stack.log')).toBe('');
});
