// What the companion template is made of, from the repo itself.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import * as template from '#agentctl/src/features/companions/utils/template.ts';
import { tempDir } from '#tests/agentctl/support/helpers.ts';

const REPO = join(import.meta.dir, '..', '..', '..', '..');
let dir = '';
let done: () => void = () => undefined;

beforeEach(() => {
  [dir, done] = tempDir();
});
afterEach(() => {
  done();
});

test('the template holds the lookup worker the companion starts, which no import reaches', () => {
  expect(template.parts().code).toContain('apps/backend/src/features/channels/utils/lookup-worker.ts');
});

test("the assembled template resolves the code's @/ imports on its own, so the companion's module graph loads", () => {
  const tree = join(dir, 'template');
  template.writeTemplate(tree);
  symlinkSync(join(REPO, 'node_modules'), join(tree, 'node_modules'));
  const run = Bun.spawnSync([process.execPath, '-e', `await import('./${template.ENTRY}')`], {
    cwd: tree,
    stderr: 'pipe',
  });
  expect(run.stderr.toString()).toBe('');
  expect(run.exitCode).toBe(0);
});
