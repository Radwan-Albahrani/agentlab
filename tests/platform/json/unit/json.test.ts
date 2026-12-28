import { expect, test } from 'bun:test';
import { fingerprint, stableJson } from '#packages/platform/src/utils/json.ts';

test('a fingerprint is the same for equal values and differs for a changed one, in the space of a number', () => {
  const task = { b: 1, a: { d: [{ y: 1, x: 2 }], c: null } };
  expect(fingerprint(task)).toBe(fingerprint({ a: { c: null, d: [{ x: 2, y: 1 }] }, b: 1 }));
  expect(fingerprint(task)).not.toBe(fingerprint({ ...task, b: 2 }));
  expect(fingerprint(null)).toBe(fingerprint(null));
  expect(typeof fingerprint(task)).toBe('bigint');
});

test('equal values give equal text whatever the order of their keys', () => {
  expect(stableJson({ b: 1, a: { d: [{ y: 1, x: 2 }], c: null } })).toBe(
    stableJson({ a: { c: null, d: [{ x: 2, y: 1 }] }, b: 1 }),
  );
  expect(stableJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
});

test('everything but the order of the keys is written as JSON.stringify writes it', () => {
  const value = {
    at: new Date(0),
    gone: undefined,
    list: [undefined, Number.NaN, () => 1, { z: 'é"', a: [] }],
    none: null,
    said: { toJSON: () => ({ d: 1, c: 2 }) },
  };
  expect(stableJson(value)).toBe(
    '{"at":"1970-01-01T00:00:00.000Z","list":[null,null,null,{"a":[],"z":"é\\""}],"none":null,"said":{"c":2,"d":1}}',
  );
  expect(stableJson(JSON.parse('{"b":1,"__proto__":{"a":1}}'))).toBe('{"__proto__":{"a":1},"b":1}');
  expect([stableJson('text'), stableJson(null), stableJson([2, 1])]).toEqual(['"text"', 'null', '[2,1]']);
});
