// Every transient unit agentlab starts sits in the agents' pool with a memory cap: an uncapped one once took 28 GB and
// froze the host. Each builder's own test checks its values; this catches a new builder without them.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');

function sources(): string[] {
  const out: string[] = [];
  for (const top of ['apps', 'packages']) {
    for (const f of readdirSync(join(ROOT, top), { recursive: true, encoding: 'utf8' })) {
      if (
        f.endsWith('.ts') &&
        !f.endsWith('.test.ts') &&
        !f.split('/').some((p) => p === 'node_modules' || p === 'test')
      ) {
        out.push(join(top, f));
      }
    }
  }
  return out;
}

test('every systemd-run agentlab builds names agentlab.slice and a MemoryMax', () => {
  const builders = sources().filter((f) => readFileSync(join(ROOT, f), 'utf8').includes("'systemd-run'"));
  expect(builders.length).toBeGreaterThan(0);
  const missing = builders.filter((f) => {
    const text = readFileSync(join(ROOT, f), 'utf8');
    return !text.includes('Slice=agentlab.slice') || !/MemoryMax=/.test(text);
  });
  expect(missing).toEqual([]);
});

test('every long-running host unit has a memory cap', () => {
  const dir = join(ROOT, 'host', 'systemd');
  const services = readdirSync(dir).filter((f) => f.endsWith('.service'));
  const daemons = services.filter((f) => /^Restart=always/m.test(readFileSync(join(dir, f), 'utf8')));
  expect(daemons).toContain('agentlab-watch.service');
  const uncapped = daemons.filter((f) => !/^MemoryMax=/m.test(readFileSync(join(dir, f), 'utf8')));
  expect(uncapped).toEqual([]);
});
