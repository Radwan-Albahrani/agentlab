// earlyoom on the host: installed, its settings rendered, enabled; a dry run only says so.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as earlyoom from '#agentctl/src/features/safeguards/utils/earlyoom.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { OUT, Plan } from '#agentctl/src/utils/util.ts';
import { quiet, tempDir } from '#tests/agentctl/support/helpers.ts';

let done: () => void = () => undefined;
const original = earlyoom.files.config;

beforeEach(() => {
  quiet();
  const [d, cleanup] = tempDir();
  done = cleanup;
  earlyoom.files.config = join(d, 'earlyoom');
});

afterEach(() => {
  mock.restore();
  earlyoom.files.config = original;
  done();
});

// A host where earlyoom is (or isn't) installed and running; the systemctl and apt calls it got.
function hostWith(state: { installed: boolean; running: boolean }): string[][] {
  const calls: string[][] = [];
  spyOn(earlyoom.host, 'installed').mockImplementation(() => state.installed);
  spyOn(earlyoom.host, 'enabled').mockImplementation(() => state.running);
  spyOn(earlyoom.host, 'active').mockImplementation(() => state.running);
  spyOn(util, 'run').mockImplementation((cmd) => {
    calls.push(cmd);
    return [0, ''];
  });
  return calls;
}

test('its settings: act at 6% free, our tools first, never the host’s services or data stores', () => {
  const text = earlyoom.render();
  expect(text).toContain('EARLYOOM_ARGS="-m 6 -s 50 -r 3600 ');
  const prefer = /--prefer '([^']+)'/.exec(text)?.[1] ?? '';
  const avoid = /--avoid '([^']+)'/.exec(text)?.[1] ?? '';
  for (const name of ['bun', 'node', 'vitest', 'chromium', 'playwright', 'claude']) {
    expect(new RegExp(prefer).test(`/usr/bin/${name}`)).toBe(true);
  }
  for (const name of ['systemd', 'dockerd', 'containerd', 'jellyfin', 'postgres', 'coolify', 'tailscaled']) {
    expect(new RegExp(avoid).test(name)).toBe(true);
  }
  expect(new RegExp(avoid).test('valkey-server')).toBe(true);
  expect(new RegExp(prefer).test('nodejs-helper')).toBe(false);
});

test('a host without it gets it installed, configured and enabled', async () => {
  const state = { installed: false, running: false };
  const calls = hostWith(state);
  const installs: string[][] = [];
  await earlyoom.ensure(new Plan(false), (packages) => {
    installs.push(packages);
    state.installed = true;
  });
  expect(installs).toEqual([['earlyoom']]);
  expect(readFileSync(earlyoom.files.config, 'utf8')).toBe(earlyoom.render());
  expect(calls).toEqual([['systemctl', 'enable', '--now', 'earlyoom']]);
});

test('changed settings restart it; the same settings leave it alone', async () => {
  const calls = hostWith({ installed: true, running: true });
  writeFileSync(earlyoom.files.config, 'EARLYOOM_ARGS="-m 10"\n');
  await earlyoom.ensure(new Plan(false), () => undefined);
  expect(calls).toEqual([['systemctl', 'restart', 'earlyoom']]);
  calls.length = 0;
  OUT.changes = [];
  await earlyoom.ensure(new Plan(false), () => undefined);
  expect(calls).toEqual([]);
  expect(OUT.changes).toEqual([]);
});

test('a dry run shows what it would do and does nothing', async () => {
  const calls = hostWith({ installed: false, running: false });
  await earlyoom.ensure(new Plan(true), () => {
    throw new Error('installed on a dry run');
  });
  expect(calls).toEqual([]);
  expect(OUT.changes.map((c) => [c.change.split(':')[0], c.done])).toEqual([
    ['install earlyoom (kills a runaway before the host freezes)', false],
    [`write ${earlyoom.files.config}`, false],
  ]);
});
