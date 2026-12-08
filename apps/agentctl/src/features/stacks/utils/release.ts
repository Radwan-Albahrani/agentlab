// How a release folder is built: one commit's code built once on the host (cli/agentctl, `git archive`, the frozen
// production install, then `finish` below). What runs from it reads its layout (layout.ts); nothing that does imports
// this, so a change to how releases are built is no change to what an apply does.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { workspaceMembers } from '@agentlab/platform/workspace';
import { hashTree } from '../../../utils/treehash.ts';
import { Failed, isFile, readText, run } from '../../../utils/util.ts';
import * as commands from './commands.ts';
import { LAYOUT, LAYOUT_FILE, STATIC, WEB_KEY } from './layout.ts';
import { errorText } from '@agentlab/platform/utils/text';

// The folders the web app is built from (what its Dockerfile copied), and what every install reads.
const WEB_FOLDERS = ['apps/web', 'packages/core', 'packages/ui'];
const ROOT_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];
const GZIPPED = /\.(js|css|svg|json)$/;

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

// What the launcher does to a release after its install: the web app, the agent commands, and the marker that says
// containers may mount it.
export function finish(release: string, previous: string | null, bun: string = process.execPath): string {
  if (!existsSync(join(release, 'package.json'))) throw new Failed(`${release} is not a release folder`);
  const web = buildWeb(release, previous, bun);
  const built = commands.build(release, previous, bun);
  writeFileSync(join(release, LAYOUT_FILE), `${LAYOUT}\n`);
  return `web app ${web}, ${built.count} agent commands (${built.built} built, ${built.reused} reused)`;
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
    process.stderr.write(`${errorText(error)}\n`);
    process.exit(1);
  }
}
