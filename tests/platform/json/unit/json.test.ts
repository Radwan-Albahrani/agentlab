import { expect, test } from 'bun:test';
import { stableJson } from '#packages/platform/src/utils/json.ts';

test('equal values give equal text whatever the order of their keys', () => {
  expect(stableJson({ b: 1, a: { d: [{ y: 1, x: 2 }], c: null } })).toBe(
    stableJson({ a: { c: null, d: [{ x: 2, y: 1 }] }, b: 1 }),
  );
  expect(stableJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
});
