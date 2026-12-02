import { expect, test } from 'bun:test';
import { ABSENT, describe as describeDiff, diff } from './diff.ts';
import { expectedDiffs, parity } from './expected.ts';

test('diff finds missing keys, extra items, other types and other values, keys in order', () => {
  const python = { b: 1, a: [1, 2, 3], c: { x: 'y' }, d: null, e: '1' };
  const ts = { a: [1, 2], b: 2, c: { x: 'y', z: true }, d: {}, e: 1 };
  expect(diff(python, ts).map(describeDiff)).toEqual([
    'a[2]: python 3, ts (absent)',
    'b: python 1, ts 2',
    'c.z: python (absent), ts true',
    'd: python null, ts {}',
    'e: python "1", ts 1',
  ]);
  expect(diff({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toEqual([]);
});

test('the same apart from the expected differences passes; anything else fails with every line', () => {
  const p = parity('gate', [
    { path: 'headers.x-agentlab-proof', why: 'the proof embeds its expiry second' },
    { path: 'body.queue', why: 'the TS stacks have a queue', python: ABSENT },
  ]);
  p.same('verify', { headers: { 'x-agentlab-proof': 'a' } }, { headers: { 'x-agentlab-proof': 'b' } });
  p.same('status', { body: { ok: true } }, { body: { ok: true, queue: 'up' } });
  expect(() => {
    p.same('other', { status: 200, body: { n: 1 } }, { status: 403, body: { n: 2 } });
  }).toThrow('gate parity, other:\n  body.n: python 1, ts 2\n  status: python 200, ts 403');
  p.finish();
});

test('a value check applies only where the value is, and must hold', () => {
  const p = parity('hub', [{ path: 'body.items[*].kind', why: 'renamed', python: 'pr', ts: 'pull-request' }]);
  expect(
    p.unexpected('x', { body: { items: [{ kind: 'pr' }] } }, { body: { items: [{ kind: 'pull-request' }] } }),
  ).toEqual([]);
  expect(p.unexpected('y', { body: { items: [{ kind: 'pr' }] } }, { body: { items: [{ kind: 'issue' }] } })).toEqual([
    'body.items[0].kind: python "pr", ts "issue"',
  ]);
  const t = parity('hub', [{ path: 'body.at', why: 'ISO vs epoch', ts: (v: unknown) => typeof v === 'number' }]);
  expect(t.unexpected('z', { body: { at: '2026-01-01' } }, { body: { at: 1 } })).toEqual([]);
  expect(t.unexpected('z', { body: { at: '2026-01-01' } }, { body: { at: '1' } })).toHaveLength(1);
});

test('an expected difference for one comparison must happen there', () => {
  const p = parity('agentctl', [{ path: 'json.result.queue', case: 'apply', why: 'new queue service' }]);
  expect(p.unexpected('apply', { json: { result: {} } }, { json: { result: {} } })).toEqual([
    'expected difference did not happen: json.result.queue [apply] (new queue service)',
  ]);
  expect(p.unexpected('status', { json: { result: { queue: 1 } } }, { json: { result: {} } })).toEqual([
    'json.result.queue: python 1, ts (absent)',
  ]);
});

test('finish fails on an expected difference that never happened, or names a comparison that never ran', () => {
  const p = parity('accounts', [
    { path: 'a', why: 'stale' },
    { path: 'b', why: 'gone', case: 'renamed' },
    { path: 'c', why: 'used' },
  ]);
  p.same('one', { c: 1 }, { c: 2 });
  expect(() => {
    p.finish();
  }).toThrow(
    'accounts parity:\n  expected difference never happened: a (stale)\n  expected difference names a comparison that never ran: b [renamed] (gone)',
  );
});

test('every expected difference says why and ends where its value check is', () => {
  expect(() => expectedDiffs([{ path: 'a', why: ' ' }])).toThrow('say why');
  expect(() => expectedDiffs([{ path: 'a.**', why: 'x', ts: 1 }])).toThrow('ends at the value');
  expect(() => expectedDiffs([{ path: 'a[', why: 'x' }])).toThrow('unclosed');
});
