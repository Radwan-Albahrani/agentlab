// Which chats count as stuck on a failed worktree setup that may be retried.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stamp } from '#packages/t3/src/db/index.ts';
import { setupPasses, stuckSetups } from '#packages/t3/src/db/setups.ts';
import { RECENT_MS, stops } from '#packages/t3/src/db/stopped.ts';
import { FakeT3Db } from '#tests/support/t3/fake-db.ts';
import { readSync } from '#tests/support/t3/read.ts';

const FAILED = 1_800_000_000_000;
const SLOW =
  'Workspace preparation failed during provision worktree: Git command failed in GitVcsDriver.branchExists: Git command timed out.';
let dir = '';
let path = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 't3db-setups-'));
  path = join(dir, 'statev2.sqlite');
  const db = new FakeT3Db(path);
  const chat = (id: string, output = SLOW, at = FAILED, status = 'failed') => {
    db.startThread(id, 'p', id, stamp(at - 60_000));
    db.failSetup(`r-${id}`, id, stamp(at), output, status);
  };
  chat('slow');
  chat('locked', "fatal: Unable to create '/repo/.git/index.lock': File exists.");
  chat('offline', 'fatal: unable to access the remote: Could not resolve host: git.example.com');
  chat(
    'restarted',
    'Cancelled because the server restarted before the provider work completed.',
    FAILED,
    'interrupted',
  );
  chat('no-branch', 'fatal: invalid reference: origin/gone');
  chat('cancelled', 'Workspace preparation failed: Worktree setup cancelled.');
  chat('stopped');
  db.item('r-stopped', 'stopped', 'run_interrupt_request', { message: 'Stopped by the owner' });
  chat('old', SLOW, FAILED - 21 * RECENT_MS);
  chat('archived');
  db.patchThread('archived', { archivedAt: stamp(FAILED) });
  chat('moved'); // given a folder since
  db.patchThread('moved', { worktreePath: '/repo' });
  chat('retrying'); // the Retry is under way
  db.addRun('r-retrying-2', 'retrying', 'preparing', stamp(FAILED), null);
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('only a setup that failed for what passes, lately, that nobody stopped, is stuck', () => {
  const found = readSync(path, (db) => stuckSetups(db, FAILED + 1000, RECENT_MS));
  expect(found.map((s) => s.thread).sort()).toEqual(['locked', 'offline', 'restarted', 'slow']);
  expect(found.find((s) => s.thread === 'slow')).toMatchObject({ run: 'r-slow', failed: FAILED });
  expect(readSync(path, (db) => stuckSetups(db, FAILED + 1000, RECENT_MS, ['slow'])).map((s) => s.run)).toEqual([
    'r-slow',
  ]);
});

test('a stuck setup is never a chat to say "continue" to', () => {
  const said = readSync(path, (db) => stops(db, FAILED + 1000)).map((s) => s.thread);
  expect(said).not.toContain('slow');
  expect(said).not.toContain('offline');
});

test('a timeout, a lock or no network passes; a missing branch or a bad repository does not', () => {
  expect(setupPasses(SLOW)).toBe(true);
  expect(setupPasses("error: cannot lock ref 'refs/heads/x'")).toBe(true);
  expect(setupPasses('fatal: invalid reference: origin/gone')).toBe(false);
  expect(setupPasses('fatal: not a git repository')).toBe(false);
});
