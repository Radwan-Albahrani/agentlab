// The agent commands a release carries (<release>/bin, one bundle each): the previous release's bundle for each command
// whose inputs did not change, built for the rest. A command's inputs are the files its entry reaches through its
// imports, every manifest, the lock and the Bun that bundles it.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceMembers } from '@agentlab/platform/workspace';
import { hashTree } from '../../../utils/treehash.ts';
import { importedFiles } from '../../../utils/imports.ts';
import { Failed, loadObject, readText, run } from '../../../utils/util.ts';
import { BIN } from './layout.ts';

// {command: key} of the bundles in BIN: what each was made from.
export const COMMANDS_KEY = '.commands-key';
const ENTRIES = 'apps/agent-tools/src/bin';
const WORKSPACE_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];

export interface Built {
  count: number;
  built: number;
  reused: number;
}

// The commands of a release: one per script in the agent tools' bin folder.
export function commandNames(release: string): string[] {
  const folder = join(release, ENTRIES);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) => f.slice(0, -3))
    .toSorted();
}

// What each command is bundled from, hashed.
export function commandKeys(release: string): Record<string, string> {
  const manifests = workspaceMembers(release).map((m) => `${m.dir}/package.json`);
  const bun = readText(join(release, '.bun-version'))?.trim() ?? '';
  const out: Record<string, string> = {};
  for (const name of commandNames(release)) {
    const files = importedFiles(release, [`${ENTRIES}/${name}.ts`]);
    out[name] = hashTree(release, [...WORKSPACE_FILES, ...manifests, ...files], ['command', name, bun]);
  }
  return out;
}

function kept(previous: string | null): Record<string, string> {
  if (!previous) return {};
  const got = loadObject(join(previous, COMMANDS_KEY));
  return Object.fromEntries(Object.entries(got).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

// The commands into `<release>/bin`: each bundle by the Bun the release runs, with the shebang the agent image's own Bun
// has; a command whose key is the previous release's takes that release's bundle (and its source map) as it is.
export function build(release: string, previous: string | null, bun: string): Built {
  const out = join(release, BIN);
  const keys = commandKeys(release);
  const before = kept(previous);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const todo: string[] = [];
  let reused = 0;
  for (const [name, key] of Object.entries(keys)) {
    const old = previous ? join(previous, BIN) : '';
    if (before[name] === key && existsSync(join(old, name))) {
      cpSync(join(old, name), join(out, name));
      if (existsSync(join(old, `${name}.map`))) cpSync(join(old, `${name}.map`), join(out, `${name}.map`));
      reused++;
    } else {
      todo.push(name);
    }
  }
  if (todo.length) run([bun, 'apps/agent-tools/src/build.ts', out, ...todo], { cwd: release });
  const names = Object.keys(keys);
  const missing = names.filter((name) => !existsSync(join(out, name)));
  if (!names.length || missing.length) {
    throw new Failed(`the agent commands' build left ${missing.join(', ') || 'nothing'} out of ${out}`);
  }
  writeFileSync(join(release, COMMANDS_KEY), `${JSON.stringify(keys)}\n`);
  return { count: names.length, built: todo.length, reused };
}
