// The package.json files of a workspace tree: the root's, then each member's, relative to it. Node built-ins only: the
// launcher runs overlay.ts on a release before it has any packages, so nothing it imports may come from one (and a
// node_modules folder above the release would hide the workspace's own).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function manifests(root: string): string[] {
  const out = ['package.json'];
  const top = join(root, 'package.json');
  if (!existsSync(top)) return out;
  const workspaces = (JSON.parse(readFileSync(top, 'utf8')) as { workspaces?: string[] }).workspaces ?? [];
  const members: string[] = [];
  for (const glob of workspaces) {
    if (!glob.endsWith('/*')) throw new Error(`workspaces entry ${glob}: only <folder>/* is understood`);
    const folder = glob.slice(0, -2);
    if (!existsSync(join(root, folder))) continue;
    for (const entry of readdirSync(join(root, folder))) {
      if (existsSync(join(root, folder, entry, 'package.json'))) members.push(`${folder}/${entry}/package.json`);
    }
  }
  return [...out, ...members.sort((a, b) => a.localeCompare(b))];
}
