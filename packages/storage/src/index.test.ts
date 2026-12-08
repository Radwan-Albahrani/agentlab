import { describe, expect, test } from 'bun:test';
import { buildCacheBytes, dockerBytes, imageBytes, isAgentlabVolume, SystemDf, volumeBytes } from './docker.ts';
import { caps, levelOf, overCap, poolDisk, refusal, SHARES, summarize } from './index.ts';

const G = 2 ** 30;

describe('the budget', () => {
  test('warns at 80% and blocks at 95%', () => {
    expect(levelOf(79, 100)).toBe('ok');
    expect(levelOf(80, 100)).toBe('warn');
    expect(levelOf(95, 100)).toBe('block');
    expect(levelOf(5, 0)).toBe('ok');
  });

  test('the caps are shares that fill the budget exactly', () => {
    const c = caps(100 * G);
    expect(Object.values(SHARES).reduce((n, s) => n + s, 0)).toBe(100);
    expect(c.pool).toBe(62 * G);
    expect(c['build-cache']).toBe(4 * G);
    expect(Object.values(c).reduce((n, b) => n + b, 0)).toBeLessThanOrEqual(100 * G);
  });

  test("the pool's disk is the budget less what lives outside it", () => {
    expect(poolDisk(100 * G)).toBe(77 * G);
  });

  test('sums every part and names the ones past their cap', () => {
    const b = summarize(100 * G, { pool: 50 * G, 'build-cache': 12 * G }, 1);
    expect(b.used).toBe(62 * G);
    expect(b.pct).toBe(62);
    expect(b.parts).toHaveLength(9);
    expect(overCap(b).map((p) => p.key)).toEqual(['build-cache']);
  });

  test('refuses new work at the block level, or when it would not fit', () => {
    const full = summarize(100 * G, { pool: 96 * G }, 1);
    expect(refusal(full, 'The build')).toContain('The build refused: agentlab uses');
    const room = summarize(100 * G, { pool: 60 * G }, 1);
    expect(refusal(room, 'The build', 10 * G)).toBeNull();
    expect(refusal(room, 'The build', 50 * G)).toContain('it needs about');
  });
});

describe("Docker's share", () => {
  test("reads Docker's decimal sizes", () => {
    expect(dockerBytes('571.7MB')).toBe(571_700_000);
    expect(dockerBytes('12.29kB')).toBe(12_290);
    expect(dockerBytes('0B')).toBe(0);
    expect(dockerBytes('N/A')).toBe(0);
  });

  test("counts only agentlab's images and volumes, shared layers once", () => {
    const df = SystemDf.parse({
      Images: [
        {
          ID: 'a',
          Repository: 'agentlab/hub',
          Tag: 'latest',
          Size: '',
          SharedSize: '300MB',
          UniqueSize: '200MB',
          Containers: '1',
        },
        {
          ID: 'b',
          Repository: 'agentlab-check-ts',
          Tag: '1',
          Size: '',
          SharedSize: '300MB',
          UniqueSize: '500MB',
          Containers: '0',
        },
        {
          ID: 'c',
          Repository: 'jellyfin/jellyfin',
          Tag: 'latest',
          Size: '',
          SharedSize: '0B',
          UniqueSize: '2GB',
          Containers: '1',
        },
      ],
      Volumes: [
        { Name: 'agentlab-hub-bun-1', Labels: '', Size: '100MB', Links: '0' },
        { Name: 'run-1', Labels: 'agentlab.check=1', Size: '1MB', Links: '0' },
        { Name: 'coolify-db', Labels: 'x=y', Size: '1GB', Links: '1' },
      ],
      BuildCache: [{ Size: '1GB', InUse: 'false' }],
    });
    expect(imageBytes(df)).toBe(1_000_000_000);
    expect(volumeBytes(df)).toBe(101_000_000);
    expect(buildCacheBytes(df)).toBe(1e9);
    expect(isAgentlabVolume({ Name: 'coolify-db', Labels: '' })).toBe(false);
  });
});
