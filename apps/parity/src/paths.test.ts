import { expect, test } from 'bun:test';
import { covers, formatPath, matches, parsePattern } from './paths.ts';

test('a path reads as code would write it, quoting keys that are not plain names', () => {
  expect(formatPath(['body', 'agents', 0, 'id'])).toBe('body.agents[0].id');
  expect(formatPath(['files', 'compose/core/docker-compose.yml', 'services'])).toBe(
    'files["compose/core/docker-compose.yml"].services',
  );
  expect(formatPath([])).toBe('(root)');
  expect(formatPath([2, 'x'])).toBe('[2].x');
});

test('patterns name exact paths, any segment, any index, key globs and any run of segments', () => {
  const at = (pattern: string, path: (string | number)[]): boolean => matches(parsePattern(pattern), path);
  expect(at('body.agents[0].id', ['body', 'agents', 0, 'id'])).toBe(true);
  expect(at('body.agents[1].id', ['body', 'agents', 0, 'id'])).toBe(false);
  expect(at('body.agents[*].id', ['body', 'agents', 7, 'id'])).toBe(true);
  expect(at('body.*.id', ['body', 'agents', 'id'])).toBe(true);
  expect(at('body.*.id', ['body', 'id'])).toBe(false);
  expect(at('headers.x-agentlab-*', ['headers', 'x-agentlab-proof'])).toBe(true);
  expect(at('**.digest', ['a', 'b', 0, 'digest'])).toBe(true);
  expect(at('**.digest', ['digest'])).toBe(true);
  expect(at('a.**', ['a'])).toBe(true);
  expect(
    at('files["compose/*/docker-compose.yml"].services.queue', [
      'files',
      'compose/sara/docker-compose.yml',
      'services',
      'queue',
    ]),
  ).toBe(true);
  expect(at('files["a.yml"]', ['files', 'b.yml'])).toBe(false);
  expect(at('files["a.\\"q\\".yml"]', ['files', 'a."q".yml'])).toBe(true);
});

test('a pattern covers the paths inside what it names', () => {
  expect(covers(parsePattern('body.agent'), ['body', 'agent', 'id'])).toBe(true);
  expect(covers(parsePattern('body.agent'), ['body', 'agents'])).toBe(false);
});

test('a broken pattern says where', () => {
  expect(() => parsePattern('a[0')).toThrow('unclosed');
  expect(() => parsePattern('a["x]')).toThrow('unclosed quote');
  expect(() => parsePattern('a[x]')).toThrow('neither an index');
});
