import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parity } from './expected.ts';
import { put, workdir } from './process.ts';
import { parseEnv, parseUnit, snapshot } from './tree.ts';

const dirs: (() => void)[] = [];
afterEach(() => {
  for (const remove of dirs.splice(0)) remove();
});

function folder(): string {
  const w = workdir('parity-tree-');
  dirs.push(w.remove);
  return w.dir;
}

test("two renders that mean the same compare the same: YAML quoting and key order, JSON's spacing", () => {
  const a = folder();
  const b = folder();
  put(join(a, 'compose/core/docker-compose.yml'), '# core\nservices:\n  gate:\n    image: "gate:1"\n    ports: [80]\n');
  put(join(b, 'compose/core/docker-compose.yml'), 'services:\n  gate:\n    ports:\n      - 80\n    image: gate:1\n');
  put(join(a, 'cluster.json'), '{"a":1,"b":[1,2]}');
  put(join(b, 'cluster.json'), '{\n  "b": [1, 2],\n  "a": 1\n}\n');
  parity('tree').same('render', snapshot(a), snapshot(b));
});

test('modes, links and folders are part of the snapshot', () => {
  const dir = folder();
  put(join(dir, 'secrets/session.key'), 'k\n', 0o600);
  chmodSync(join(dir, 'secrets'), 0o700);
  symlinkSync('secrets/session.key', join(dir, 'key'));
  const snap = snapshot(dir);
  expect(snap['secrets/']).toEqual({ mode: '0700', dir: true });
  expect(snap['secrets/session.key']).toEqual({ mode: '0600', content: ['k', ''] });
  expect(snap['key']?.link).toBe('secrets/session.key');
});

test('a difference names the file and the place inside it', () => {
  const a = folder();
  const b = folder();
  put(join(a, 'compose/sara/docker-compose.yml'), 'services:\n  agent:\n    mem_limit: 12g\n');
  put(
    join(b, 'compose/sara/docker-compose.yml'),
    'services:\n  agent:\n    mem_limit: 12g\n  queue:\n    image: valkey\n',
  );
  const p = parity('tree', [
    { path: '["compose/*/docker-compose.yml"].content.services.queue', why: 'every TS stack has its own queue' },
  ]);
  expect(p.unexpected('render', snapshot(a), snapshot(b))).toEqual([]);
  put(join(b, 'compose/sara/docker-compose.yml'), 'services:\n  agent:\n    mem_limit: 8g\n');
  expect(p.unexpected('render', snapshot(a), snapshot(b))).toEqual([
    '["compose/sara/docker-compose.yml"].content.services.agent.mem_limit: python "12g", ts "8g"',
  ]);
});

test('env files, units, TOML and binary files are parsed by kind; include and parse narrow it', () => {
  const dir = folder();
  put(join(dir, 'a.env'), '# x\nA=1\nexport B="two"\n\nC\n');
  put(join(dir, 'u/agentlab-watch.service'), '[Unit]\nAfter=a\nAfter=b\n[Service]\nExecStart=/bin/x watch\n');
  put(join(dir, 'c.toml'), 'name = "x"\n[auth]\nmode = "none"\n');
  writeFileSync(join(dir, 'blob.bin'), Buffer.from([0, 1, 2]));
  put(join(dir, 'skip.txt'), 'no');
  put(join(dir, 'custom.conf'), 'a b c');
  const snap = snapshot(dir, {
    include: (rel) => !rel.endsWith('.txt'),
    parse: (rel, text) => (rel.endsWith('.conf') ? text.split(' ') : undefined),
  });
  expect(snap['a.env']?.content).toEqual({ A: '1', B: '"two"', C: '' });
  expect(snap['u/agentlab-watch.service']?.content).toEqual({
    Unit: { After: ['a', 'b'] },
    Service: { ExecStart: ['/bin/x watch'] },
  });
  expect(snap['c.toml']?.content).toEqual({ name: 'x', auth: { mode: 'none' } });
  expect(snap['custom.conf']?.content).toEqual(['a', 'b', 'c']);
  expect(snap['blob.bin']?.content).toEqual({
    sha256: createHash('sha256')
      .update(Buffer.from([0, 1, 2]))
      .digest('hex'),
    size: 3,
  });
  expect('skip.txt' in snap).toBe(false);
  expect(parseEnv('X=a=b')).toEqual({ X: 'a=b' });
  expect(parseUnit('Orphan=1\n[S]\n; c\nK = v\n')).toEqual({ S: { K: ['v'] } });
});
