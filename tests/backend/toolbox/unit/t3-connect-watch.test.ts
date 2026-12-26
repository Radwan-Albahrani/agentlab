// image/agent-t3-connect over a fake `t3`: it revokes the devices T3 Connect trusted unless the cluster allows it, logs one
// line with a count (never a device's code), and writes the state the hub's card reads.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', '..', '..', '..', 'image', 'agent-t3-connect');
const PATH = process.env['PATH'] ?? '/usr/bin:/bin';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 't3-connect-'));
  mkdirSync(join(dir, 'bin'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// A `t3` that answers `status --json`, `connect status --json` (`link`: not linked when '') and
// `auth connect-device list --json` from files, and notes each revoke.
function fakeT3(status: unknown, trusted: string[], link = ''): void {
  writeFileSync(join(dir, 'status.json'), JSON.stringify(status));
  writeFileSync(join(dir, 'link.json'), JSON.stringify({ linked: link !== '', linkMode: link || undefined }));
  writeFileSync(
    join(dir, 'list.json'),
    JSON.stringify({ waiting: [], trusted: trusted.map((verificationCode) => ({ verificationCode })) }),
  );
  const t3 = join(dir, 'bin', 't3');
  writeFileSync(
    t3,
    [
      '#!/bin/sh',
      `case "$*" in`,
      `  "status --json") cat "${dir}/status.json" ;;`,
      `  "connect status --json") cat "${dir}/link.json" ;;`,
      `  "auth connect-device list --json") cat "${dir}/list.json" ;;`,
      `  "auth connect-device revoke "*) echo "$4" >>"${dir}/revoked" ;;`,
      `  *) exit 2 ;;`,
      `esac`,
      '',
    ].join('\n'),
  );
  chmodSync(t3, 0o755);
}

interface Watch {
  log: string;
  state: unknown;
  revoked: string[];
}

const read = (path: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

// The first look of the watch (it sleeps between looks): waits for its state file (`answers` false: a moment, for a
// look that cannot write one), then stops it.
async function watch(env: Record<string, string> = {}, answers = true): Promise<Watch> {
  const state = join(dir, 'state', 't3-connect.json');
  const p = Bun.spawn(['bash', SCRIPT], {
    env: {
      PATH: `${join(dir, 'bin')}:${PATH}`,
      HOME: dir,
      T3_CONNECT_STATE: state,
      T3_CONNECT_POLICY: join(dir, 'policy.json'),
      T3_CONNECT_EVERY: '60',
      T3_CONNECT_RETRY: '60',
      ...env,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    detached: true, // its own process group, so the stop takes its sleep along
  });
  const until = Date.now() + (answers ? 10_000 : 400);
  for (;;) {
    if ((answers && read(state).includes('"on"')) || Date.now() >= until) break; // "on": written by a look
    await Bun.sleep(20);
  }
  process.kill(-p.pid, 'SIGKILL');
  await p.exited;
  const written = read(state);
  return {
    log: await new Response(p.stdout).text(),
    state: written ? (JSON.parse(written) as unknown) : null,
    revoked: read(join(dir, 'revoked')).split('\n').filter(Boolean),
  };
}

const ON = { connect: { enabled: true, revoked: false } };
const OFF = { connect: { enabled: false, revoked: false } };

test('with T3 Connect not allowed, it revokes every trusted device and says how many, never which', async () => {
  fakeT3(OFF, ['K7QM-2XFD', 'ABCD-1234']);
  const got = await watch();
  expect(got.revoked).toEqual(['K7QM-2XFD', 'ABCD-1234']);
  expect(got.log).toContain('T3 Connect is off for this cluster: revoked 2 device(s)');
  expect(got.log).not.toContain('K7QM');
  expect(got.state).toMatchObject({ on: false, allowed: false, revoked: 2 });
});

test('with none to revoke, it still logs its one line, with 0', async () => {
  fakeT3(OFF, []);
  const got = await watch();
  expect(got.revoked).toEqual([]);
  expect(got.log).toContain('revoked 0 device(s)');
  expect(got.state).toMatchObject({ on: false, allowed: false, revoked: 0 });
});

test('it reports T3 Connect on, so the hub and doctor can warn', async () => {
  fakeT3(ON, []);
  expect((await watch()).state).toMatchObject({ on: true, allowed: false, revoked: 0 });
});

test('with T3 Connect allowed by the cluster, it revokes nothing and reports it as allowed', async () => {
  fakeT3(ON, ['K7QM-2XFD']);
  const got = await watch({ AGENTLAB_T3_CONNECT: '1' });
  expect(got.revoked).toEqual([]);
  expect(got.log).toContain('T3 Connect is allowed by the cluster');
  expect(got.state).toMatchObject({ on: true, allowed: true, revoked: 0 });
});

test('allowed for notifications only, it still revokes every device, and reports it as allowed', async () => {
  fakeT3(ON, ['K7QM-2XFD']);
  const got = await watch({ AGENTLAB_T3_CONNECT: 'publish' });
  expect(got.revoked).toEqual(['K7QM-2XFD']);
  expect(got.log).toContain('T3 Connect is for notifications only for this cluster: revoked 1 device(s)');
  expect(got.state).toMatchObject({ on: true, allowed: true, revoked: 1 });
});

// The state as an earlier run left it.
function seed(state: { link: string; lost: boolean }): void {
  mkdirSync(join(dir, 'state'), { recursive: true });
  writeFileSync(join(dir, 'state', 't3-connect.json'), JSON.stringify(state));
}

const ALLOWED = { AGENTLAB_T3_CONNECT: '1' };

test('it remembers the link while allowed, and marks it lost once the cluster turns it off', async () => {
  fakeT3(ON, [], 'managed');
  expect((await watch(ALLOWED)).state).toMatchObject({ link: 'managed', lost: false, relink: '' });
  fakeT3(OFF, []);
  seed({ link: 'managed', lost: false });
  expect((await watch()).state).toMatchObject({ link: 'managed', lost: true, relink: '' });
});

test('the loss is written before T3’s CLI answers, so a quick return to allowed still asks', async () => {
  seed({ link: 'managed', lost: false });
  writeFileSync(join(dir, 'bin', 't3'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'bin', 't3'), 0o755);
  expect((await watch({}, false)).state).toEqual({ link: 'managed', lost: true });
});

test('allowed again and not linked, an agent that was linked is asked to relink the way the cluster allows', async () => {
  fakeT3(OFF, []);
  seed({ link: 'managed', lost: true });
  expect((await watch(ALLOWED)).state).toMatchObject({ lost: true, relink: 'managed' });
  seed({ link: 'managed', lost: true });
  expect((await watch({ AGENTLAB_T3_CONNECT: 'publish' })).state).toMatchObject({ relink: 'publish_only' });
});

test('linked again, nothing is asked; one never linked, or unlinked by its person, is never asked', async () => {
  fakeT3(ON, [], 'publish_only');
  seed({ link: 'managed', lost: true });
  expect((await watch(ALLOWED)).state).toMatchObject({ link: 'publish_only', lost: false, relink: '' });
  fakeT3(OFF, []);
  seed({ link: 'managed', lost: false });
  expect((await watch(ALLOWED)).state).toMatchObject({ link: '', relink: '' });
  rmSync(join(dir, 'state'), { recursive: true });
  expect((await watch(ALLOWED)).state).toMatchObject({ link: '', relink: '' });
});

test('a policy that already denies counts as turned off, before the container is made again', async () => {
  fakeT3(OFF, []);
  writeFileSync(join(dir, 'policy.json'), JSON.stringify({ limits: { connect: false } }));
  seed({ link: 'managed', lost: false });
  expect((await watch(ALLOWED)).state).toMatchObject({ link: 'managed', lost: true });
});

test('while T3’s CLI does not answer it writes no state and revokes nothing', async () => {
  writeFileSync(join(dir, 'bin', 't3'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'bin', 't3'), 0o755);
  const got = await watch({}, false);
  expect(got.state).toBeNull();
  expect(got.revoked).toEqual([]);
});
