import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceOf } from './measure.ts';

const dir = mkdtempSync(join(tmpdir(), 'storage-measure-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('which disk a path is on', () => {
  const mounts = join(dir, 'mounts');
  writeFileSync(
    mounts,
    [
      '/dev/sde / ext4 rw 0 0',
      '/dev/loop0 /srv/agentlab/agents btrfs rw 0 0',
      '/dev/loop0 /srv/agentlab/hostagent btrfs rw 0 0',
    ].join('\n'),
  );

  test('the longest mount over it wins, a bind mount from the pool reads as the pool', () => {
    expect(sourceOf('/srv/agentlab/agents/sara', mounts)).toBe('/dev/loop0');
    expect(sourceOf('/srv/agentlab/hostagent/home', mounts)).toBe('/dev/loop0');
    expect(sourceOf('/srv/agentlab/backups', mounts)).toBe('/dev/sde');
    expect(sourceOf('/srv/agentlab/agentsx', mounts)).toBe('/dev/sde');
  });

  test('nothing when the mount table cannot be read', () => {
    expect(sourceOf('/x', join(dir, 'missing'))).toBe('');
  });
});
