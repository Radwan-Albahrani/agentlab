import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const guard = join(import.meta.dir, '../../../support/guard.ts');

// runs one test file under the guard with `shared` as the machine's temporary folder, and waits for its cleanup
async function run(body: string, seed: (shared: string) => void = () => {}): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'guard-tmp-'));
  const shared = join(dir, 'tmp');
  try {
    mkdirSync(shared);
    seed(shared);
    writeFileSync(
      join(dir, 'left.test.ts'),
      `import { test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
test('leaves a folder', () => { mkdtempSync(tmpdir() + '/left-'); ${body} });
`,
    );
    const ran = Bun.spawn([process.execPath, 'test', '--preload', guard, './left.test.ts'], {
      cwd: dir,
      env: { ...process.env, TMPDIR: shared },
      stdout: 'ignore',
      stderr: 'ignore',
    });
    await ran.exited;
    while (readdirSync(shared).some((name) => name === `al-test-${ran.pid}`)) await Bun.sleep(10);
    return readdirSync(shared);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('what a run leaves in the temporary folder goes when it ends', async () => {
  expect(await run('')).toEqual([]);
});

test('a killed run leaves nothing either', async () => {
  expect(await run("process.kill(process.pid, 'SIGKILL');")).toEqual([]);
});

test('a run clears the folder of a process that is gone, and keeps that of a running one', async () => {
  const gone = Bun.spawnSync(['true']).pid;
  const left = await run('', (shared) => {
    mkdirSync(join(shared, `al-test-${gone}`, 'agent-home-x'), { recursive: true });
    mkdirSync(join(shared, `al-test-${process.pid}`));
  });
  expect(left).toEqual([`al-test-${process.pid}`]);
});
