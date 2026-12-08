// The files a program reaches through its imports: what a bundle is made of, and what `apply` can run. Relative imports
// and workspace packages (where Bun resolves them, else the whole member) are followed; third-party packages are not,
// the lock stands for them.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { workspaceMembers } from '@agentlab/platform/workspace';

const SOURCE = /\.(ts|tsx|js|mjs)$/;

// Every file under `dir` (relative to `root`), for a package that can't be resolved to the files it was imported by.
function filesUnder(root: string, dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(root, rel));
    else out.push(rel);
  }
  return out;
}

// The files `entries` (relative to `root`) reach, themselves included, sorted; the files in `leave` are not entered.
export function importedFiles(root: string, entries: readonly string[], leave: readonly string[] = []): string[] {
  const top = realpathSync(root);
  const members = new Map(workspaceMembers(root).map((m) => [m.name, m.dir]));
  const seen = new Set<string>();
  const ts = new Bun.Transpiler({ loader: 'ts' });
  const tsx = new Bun.Transpiler({ loader: 'tsx' });

  const visit = (file: string): void => {
    if (seen.has(file) || leave.includes(file)) return;
    seen.add(file);
    if (!SOURCE.test(file)) return;
    const text = readFileSync(join(top, file), 'utf8');
    const scan = file.endsWith('x') ? tsx : ts;
    for (const { path } of scan.scanImports(text)) {
      if (path.startsWith('.')) {
        const target = relative(top, resolve(top, dirname(file), path));
        if (existsSync(join(top, target)) && statSync(join(top, target)).isFile()) visit(target);
        continue;
      }
      if (path.startsWith('node:') || path.startsWith('bun:')) continue;
      let found: string;
      try {
        found = relative(top, realpathSync(Bun.resolveSync(path, join(top, dirname(file)))));
      } catch {
        // not installed here: a workspace package counts by its whole folder
        const name = path.split('/').slice(0, 2).join('/');
        const dir = members.get(name);
        if (dir) for (const f of filesUnder(top, dir)) visit(f);
        continue;
      }
      if (!found.startsWith('..') && !found.split('/').includes('node_modules')) visit(found);
    }
  };
  for (const entry of entries) visit(entry);
  return [...seen].sort();
}
