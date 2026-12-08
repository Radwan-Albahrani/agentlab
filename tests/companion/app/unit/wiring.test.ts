import { fresh, slack } from '../../support/harness.ts';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, expect, test } from 'bun:test';
import '#companion/src/main.ts'; // imports every module, as the running companion does

const SRC = join(Bun.resolveSync('#companion/src/main.ts', import.meta.dir), '..');
// a Button tuple: [action id, label, value, style] with a literal id (a template's ${...} as one example)
const BUTTON = /\[\s*(['`])([\w${}.]+)\1\s*,[^[\]]*?,\s*(?:null|'primary'|'danger')\s*,?\s*\]/g;

function buttonIds(): Set<string> {
  const found = new Set<string>();
  for (const path of new Glob('**/*.ts').scanSync(SRC)) {
    for (const m of readFileSync(join(SRC, path), 'utf8').matchAll(BUTTON)) {
      found.add((m[2] ?? '').replaceAll(/\$\{[^}]*\}/g, '0'));
    }
  }
  return found;
}

beforeAll(async () => {
  await fresh();
});

test('every button has its handler', () => {
  const ids = buttonIds();
  for (const id of ['errand_approve', 'post_send', 'inbox_decline', 'draft_post', 'poll_close', 'poll_vote_0']) {
    expect(ids).toContain(id);
  }
  const matchers = (slack?.actions ?? []).map(([m]) => m);
  for (const id of ids) {
    const handled = matchers.some((m) => (typeof m === 'string' ? m === id : new RegExp(`^(?:${m.source})$`).test(id)));
    expect(handled ? id : `${id} has no handler`).toBe(id);
  }
});
