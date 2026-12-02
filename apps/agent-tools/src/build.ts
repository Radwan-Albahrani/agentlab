// Builds one bundle per command (dist/<command>), as the agent image installs them in /usr/local/bin: run by the Bun
// the image carries. Usage: bun src/build.ts [out dir]
import { chmodSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

export const BUN = '/opt/agentlab/bun/bun'; // the image's own Bun, never the agent's ~/.bun
const BIN = join(import.meta.dir, 'bin');

export const COMMANDS = readdirSync(BIN)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => basename(f, '.ts'))
  .toSorted();

export async function build(out: string): Promise<string[]> {
  const built: string[] = [];
  for (const command of COMMANDS) {
    const result = await Bun.build({
      entrypoints: [join(BIN, `${command}.ts`)],
      target: 'bun',
      sourcemap: 'linked',
      banner: `#!${BUN}`,
      naming: command,
      outdir: out,
    });
    if (!result.success) throw new AggregateError(result.logs, `${command} did not build`);
    chmodSync(join(out, command), 0o755);
    built.push(command);
  }
  return built;
}

if (import.meta.main) {
  const out = process.argv[2] ?? join(import.meta.dir, '..', 'dist');
  for (const command of await build(out)) process.stdout.write(`built ${join(out, command)}\n`);
}
