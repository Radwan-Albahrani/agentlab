import { describe, expect, test } from 'bun:test';
import { caps, levelOf, overCap, poolDisk, refusal, SHARES, summarize } from './storage.ts';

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
