// The release folder: one commit's code built once on the host (cli/agentctl, `git archive`, the frozen production
// install, then `finish` below), and the one thing every container of ours runs its code from. The images hold only
// the runtime; each container mounts the releases folder read-only and starts its program from `current`, so a code
// change is a new folder, a switch of `current` and a restart of the processes the change reaches (reload.ts).
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { workspaceMembers } from '@agentlab/platform/workspace';
import { hashTree } from '../../../utils/treehash.ts';
import { Failed, isFile, readText, run } from '../../../utils/util.ts';
import { memberDirs } from './images.ts';

export const DIR = '/opt/agentlab/releases';
export const CURRENT = `${DIR}/current`;
// What a release built for containers that mount it holds (.layout): older releases have none, and their images carry
// their code, so a rollback to one goes back to those images. 2: the services' code and the web app; 3: also the agent
// image's commands (bin/), which the agents' containers mount.
export const LAYOUT_FILE = '.layout';
export const LAYOUT = 3;
export const SERVICES_FROM = 2;
export const AGENTS_FROM = 3;
export const BIN = 'bin';
export const WEB_KEY = '.web-key';
export const COMMANDS_KEY = '.commands-key';
// Where the hub serves the web app from, and the folders the web app is built from (what its Dockerfile copied).
export const STATIC = 'apps/hub/static';
const WEB_FOLDERS = ['apps/web', 'packages/core', 'packages/ui'];
const ROOT_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];
const GZIPPED = /\.(js|css|svg|json)$/;

// The layout the release at `dir` was built with; 0 for one from before releases were mounted.
export function layout(dir: string): number {
  return Number(readText(join(dir, LAYOUT_FILE))?.trim()) || 0;
}

// Whether the services (gate, hub, Docket, channels) may run from the release at `dir`.
export function mounted(dir: string): boolean {
  return layout(dir) >= SERVICES_FROM;
}

// Whether the agents' containers may run their commands and Accounts from it.
export function agentsMounted(dir: string): boolean {
  return layout(dir) >= AGENTS_FROM;
}

// A hash of everything the web app is built from: the lock, each member's manifest and the three folders.
export function webKey(dir: string): string {
  const manifests = workspaceMembers(dir).map((m) => `${m.dir}/package.json`);
  return hashTree(dir, [...ROOT_FILES, ...manifests, ...WEB_FOLDERS], 'web');
}

// Each script, style and icon over 1 KB gzipped once beside itself: the hub sends the .gz as it is.
export function precompress(dist: string): void {
  for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !GZIPPED.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    if (statSync(path).size <= 1024) continue;
    writeFileSync(`${path}.gz`, gzipSync(readFileSync(path), { level: 9 }));
  }
}

// The web app's bundle into `<release>/apps/hub/static`: the previous release's when nothing it is built from changed,
// else built in a scratch folder beside the release (its dev dependencies stay out of the release's install).
export function buildWeb(release: string, previous: string | null, bun: string): 'reused' | 'built' {
  const key = webKey(release);
  const target = join(release, STATIC);
  if (previous && readText(join(previous, WEB_KEY))?.trim() === key && isFile(join(previous, STATIC, 'index.html'))) {
    cpSync(join(previous, STATIC), target, { recursive: true });
    writeFileSync(join(release, WEB_KEY), `${key}\n`);
    return 'reused';
  }
  const scratch = `${release}.web`;
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  try {
    for (const file of [...ROOT_FILES, ...workspaceMembers(release).map((m) => `${m.dir}/package.json`)]) {
      mkdirSync(join(scratch, file, '..'), { recursive: true });
      cpSync(join(release, file), join(scratch, file));
    }
    for (const folder of WEB_FOLDERS) {
      cpSync(join(release, folder), join(scratch, folder), {
        recursive: true,
        filter: (src) => !src.split('/').includes('node_modules'),
      });
    }
    run([bun, 'install', '--frozen-lockfile', '--silent', '--filter', '@agentlab/web'], { cwd: scratch });
    const web = join(scratch, 'apps', 'web');
    run([bun, '--bun', 'vite', 'build', '--logLevel', 'warn'], { cwd: web });
    const dist = join(web, 'dist');
    if (!isFile(join(dist, 'index.html'))) throw new Failed(`the web app's build left no ${dist}/index.html`);
    precompress(dist);
    rmSync(target, { recursive: true, force: true });
    cpSync(dist, target, { recursive: true });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  writeFileSync(join(release, WEB_KEY), `${key}\n`);
  return 'built';
}

// A hash of everything the agent commands are bundled from: the lock, each member's manifest, the commands' members
// and every one they depend on, and the Bun that bundles them.
export function commandsKey(release: string): string {
  const manifests = workspaceMembers(release).map((m) => `${m.dir}/package.json`);
  const bun = readText(join(release, '.bun-version'))?.trim() ?? '';
  return hashTree(
    release,
    [...ROOT_FILES, ...manifests, ...memberDirs(release, ['apps/agent-tools'])],
    ['commands', bun],
  );
}

// One bundle per agent command into `<release>/bin` (the agent image links /usr/local/bin/<command> to them): the
// previous release's when nothing they are bundled from changed, else built by the Bun the release runs, with the
// shebang the agent image's own Bun has.
export function buildCommands(
  release: string,
  previous: string | null,
  bun: string,
): { count: number; reused: boolean } {
  const out = join(release, BIN);
  const key = commandsKey(release);
  rmSync(out, { recursive: true, force: true });
  const kept = previous ? join(previous, BIN) : '';
  if (
    previous &&
    readText(join(previous, COMMANDS_KEY))?.trim() === key &&
    existsSync(kept) &&
    readdirSync(kept).length
  ) {
    cpSync(kept, out, { recursive: true });
    writeFileSync(join(release, COMMANDS_KEY), `${key}\n`);
    return { count: readdirSync(out).filter((f) => !f.endsWith('.map')).length, reused: true };
  }
  mkdirSync(out, { recursive: true });
  run([bun, 'apps/agent-tools/src/build.ts', out], { cwd: release });
  const built = readdirSync(out).filter((f) => !f.endsWith('.map'));
  if (!built.length) throw new Failed(`the agent commands' build left nothing in ${out}`);
  writeFileSync(join(release, COMMANDS_KEY), `${key}\n`);
  return { count: built.length, reused: false };
}

// What the launcher does to a release after its install: the web app, the agent commands, and the marker that says
// containers may mount it.
export function finish(release: string, previous: string | null, bun: string = process.execPath): string {
  if (!existsSync(join(release, 'package.json'))) throw new Failed(`${release} is not a release folder`);
  const web = buildWeb(release, previous, bun);
  const commands = buildCommands(release, previous, bun);
  writeFileSync(join(release, LAYOUT_FILE), `${LAYOUT}\n`);
  return `web app ${web}, ${commands.count} agent commands ${commands.reused ? 'reused' : 'built'}`;
}

if (import.meta.main) {
  const [command, release, flag, previous] = process.argv.slice(2);
  if (command !== 'finish' || !release) {
    process.stderr.write('usage: release.ts finish <release folder> [--previous <release folder>]\n');
    process.exit(2);
  }
  try {
    process.stdout.write(`${finish(release, flag === '--previous' && previous ? previous : null)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
