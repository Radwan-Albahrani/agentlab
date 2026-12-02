import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClusterFile, ClusterJson, companionAgent, isAgentId, isCompanionName, readCluster } from './index.ts';
import { exampleCluster } from './testing.ts';

const dir = mkdtempSync(join(tmpdir(), 'cluster-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('names', () => {
  test('agent ids: lowercase, no reserved names', () => {
    expect(isAgentId('sara')).toBe(true);
    expect(isAgentId('s')).toBe(true);
    expect(isAgentId('sara-side')).toBe(true);
    expect(isAgentId('hub')).toBe(false);
    expect(isAgentId('Sara')).toBe(false);
    expect(isAgentId('sara-')).toBe(false);
  });

  test('companion names', () => {
    expect(isCompanionName('leafy')).toBe(true);
    expect(isCompanionName('a')).toBe(false);
    expect(isCompanionName('../x')).toBe(false);
  });
});

describe('cluster.json', () => {
  test('the example is valid and finds a companion agent', () => {
    const cluster = ClusterJson.parse(exampleCluster());
    expect(companionAgent(cluster, 'leafy')).toBe('adam');
    expect(companionAgent(cluster, 'nobody')).toBeUndefined();
  });

  test('a chat app the cluster does not know is refused', () => {
    const bad = exampleCluster() as unknown as { companions: { apps: string[] }[] };
    bad.companions[0] = { ...bad.companions[0], apps: ['irc'] };
    expect(() => ClusterJson.parse(bad)).toThrow();
  });

  test('a broken file keeps the last good one; none ever read is an error', () => {
    const path = join(dir, 'cluster.json');
    const errors: string[] = [];
    const file = new ClusterFile(path, (why) => errors.push(why));
    expect(() => file.get()).toThrow();
    writeFileSync(path, JSON.stringify(exampleCluster()));
    expect(file.get().name).toBe('example');
    writeFileSync(path, '{"name": ');
    expect(file.get().name).toBe('example');
    expect(errors.length).toBe(2);
    writeFileSync(path, JSON.stringify({ ...exampleCluster(), name: 'renamed' }));
    expect(readCluster(path).name).toBe('renamed');
    expect(file.get().name).toBe('renamed');
  });
});
