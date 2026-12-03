// The suites with other chat apps: the apps (COMPANION_APPS) are fixed when config.ts first loads, so each runs in a
// `bun test --isolate` of its own, from a hidden folder a plain `bun test` passes over.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';

const SUITES: Record<string, string> = {
  '.telegram': 'telegram',
  '.whatsapp': 'whatsapp',
  '.discord': 'discord',
  '.apps': 'slack,telegram,whatsapp',
};

for (const [folder, apps] of Object.entries(SUITES)) {
  const dir = join(import.meta.dir, folder);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.test.ts')) : [];
  test.skipIf(!files.length)(
    `the ${apps} suite`,
    async () => {
      const env: Record<string, string | undefined> = { ...process.env, COMPANION_APPS: apps };
      delete env['COMPANION_TEST_ROOT']; // a fresh root of its own
      const proc = Bun.spawn([process.execPath, 'test', '--isolate', `./${folder}`], {
        cwd: import.meta.dir,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) console.error(`${out}\n${err}`.split('\n').slice(-120).join('\n'));
      expect(code).toBe(0);
    },
    600_000,
  );
}
