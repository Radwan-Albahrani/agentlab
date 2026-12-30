import { afterAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockTree, TREE_LOCK } from '@agentlab/platform/files/tree-lock';

const folder = mkdtempSync(join(tmpdir(), 'tree-lock-'));
const lock = join(folder, TREE_LOCK);
const HOUR_S = 3600;

beforeEach(() => {
  rmSync(lock, { force: true });
});
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

test('one holder at a time, and free again once released', () => {
  const release = lockTree(folder);
  expect(release).toBeDefined();
  expect(lockTree(folder)).toBeUndefined();
  release?.();
  expect(existsSync(lock)).toBe(false);
});

test('a lock left behind is taken over, even when its process id is another program by now', () => {
  writeFileSync(lock, `${process.pid}`);
  expect(lockTree(folder)).toBeUndefined();
  const old = Date.now() / 1000 - 2 * HOUR_S;
  utimesSync(lock, old, old);
  expect(lockTree(folder)).toBeDefined();
});
