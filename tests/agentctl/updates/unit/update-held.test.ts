// A held release (rolled back after it came up unhealthy) waits for a newer commit, which the update pulls to see.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { Cluster } from '#agentctl/src/utils/config.ts';
import * as lock from '#agentctl/src/utils/lock.ts';
import * as update from '#agentctl/src/features/updates/command.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

class Rerun extends Error {}

let done: () => void = () => undefined;
let cfg: Cluster;

beforeEach(() => {
  let dir: string;
  [dir, done] = tempDir();
  cfg = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${dir}"`));
  quiet();
  spyOn(util, 'needRoot').mockImplementation(() => undefined);
  spyOn(lock, 'letGo').mockImplementation(() => undefined);
  process.env['AGENTLAB_HELD'] = 'old-none';
});

afterEach(() => {
  mock.restore();
  for (const k of [
    'AGENTLAB_HELD',
    'AGENTLAB_UPDATE_FROM',
    'AGENTLAB_RELEASE_FROM',
    'AGENTLAB_UPDATE_STARTED',
    'AGENTLAB_LAUNCHED',
  ])
    delete process.env[k];
  done();
});

test('a newer commit on the branch is pulled and run, the guard looking again on it', async () => {
  const pulled = spyOn(update, 'pull').mockReturnValue(['aaa', 'bbb']);
  const rerun = spyOn(update, 'rerun').mockImplementation(() => {
    throw new Rerun();
  });
  const error = await update.runUpdate(cfg, '/dev/null').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Rerun);
  expect(pulled).toHaveBeenCalledWith('main');
  expect(rerun.mock.calls[0]?.[1]).toBe(false);
  expect(process.env['AGENTLAB_HELD']).toBeUndefined();
  expect(process.env['AGENTLAB_UPDATE_FROM']).toBe('aaa');
});

test('nothing newer: the hold is recorded and nothing deploys', async () => {
  spyOn(update, 'pull').mockReturnValue(['aaa', 'aaa']);
  const rerun = spyOn(update, 'rerun');
  const out = await update.runUpdate(cfg, '/dev/null');
  expect(out.result).toBe('held');
  expect(rerun).not.toHaveBeenCalled();
});

test('the code that takes over times the run from when it began, not from the hand-over', async () => {
  spyOn(update, 'pull').mockReturnValue(['aaa', 'bbb']);
  spyOn(update, 'rerun').mockImplementation(() => {
    throw new Rerun();
  });
  spyOn(util.clock, 'now').mockReturnValueOnce(1000).mockReturnValue(9000);
  await update.runUpdate(cfg, '/dev/null').catch(() => undefined);
  expect(process.env['AGENTLAB_UPDATE_STARTED']).toBe('1000');
});

test('the run is timed from when the launcher began it, the build of a release included, and a hand-over keeps that', async () => {
  process.env['AGENTLAB_LAUNCHED'] = '500.25';
  expect(update.startedAt()).toBe(500.25);
  process.env['AGENTLAB_UPDATE_STARTED'] = '400'; // a run before the pull began earlier
  expect(update.startedAt()).toBe(400);
  delete process.env['AGENTLAB_UPDATE_STARTED'];
  spyOn(update, 'pull').mockReturnValue(['aaa', 'bbb']);
  spyOn(update, 'rerun').mockImplementation(() => {
    throw new Rerun();
  });
  spyOn(util.clock, 'now').mockReturnValue(9000);
  await update.runUpdate(cfg, '/dev/null').catch(() => undefined);
  expect(process.env['AGENTLAB_UPDATE_STARTED']).toBe('500.25');
  delete process.env['AGENTLAB_LAUNCHED'];
  delete process.env['AGENTLAB_UPDATE_STARTED'];
  expect(update.startedAt()).toBe(9000); // started by hand through no launcher: now
});
