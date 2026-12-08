// Keeps a throttle shim linked for exactly the heavy tools installed, syncing again whenever a tool folder changes.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { logger } from '@agentlab/platform/log';

const log = logger('shim-sync');

export interface Options {
  shims: string; // the folder first on PATH
  shim: string; // the shim script, whose TOOLS line names the heavy tools
  toolDirs: string[];
  settleMs: number;
}

export function defaults(home = homedir()): Options {
  return {
    shims: '/usr/local/lib/agent-shims',
    shim: '/usr/local/lib/agent-throttle/shim',
    toolDirs: [
      '/home/linuxbrew/.linuxbrew/bin',
      '/home/linuxbrew/.linuxbrew/sbin',
      `${home}/.local/bin`,
      `${home}/.npm-global/bin`,
      `${home}/.cargo/bin`,
      `${home}/go/bin`,
      `${home}/.bun/bin`,
      '/usr/local/go/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ],
    settleMs: 300,
  };
}

const OWN = new Set(['git']); // shims of other parts of the image (agent-git, for cloned worktrees): never strays
const LINK = '../agent-throttle/shim';

// The tool names on the shim's TOOLS line.
export function heavyTools(shim: string): Set<string> {
  const line = /^TOOLS="(.*)"$/m.exec(readFileSync(shim, 'utf8'));
  if (!line) throw new Error(`${shim} has no TOOLS line`);
  return new Set((line[1] ?? '').split(/\s+/).filter(Boolean));
}

function installed(tool: string, dirs: readonly string[]): boolean {
  return dirs.some((d) => {
    try {
      const stat = statSync(join(d, tool));
      return stat.isFile() && (stat.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  });
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export function sync(tools: ReadonlySet<string>, o: Options): void {
  for (const tool of tools) {
    const link = join(o.shims, tool);
    if (installed(tool, o.toolDirs)) {
      if (!isLink(link)) symlinkSync(LINK, link);
    } else if (exists(link)) {
      unlinkSync(link);
    }
  }
  for (const stray of readdirSync(o.shims)) {
    if (!tools.has(stray) && !OWN.has(stray)) unlinkSync(join(o.shims, stray));
  }
}

function nearestExisting(path: string): string {
  let p = path;
  while (!existsSync(p) || !statSync(p).isDirectory()) {
    const up = dirname(p);
    if (up === p) return p;
    p = up;
  }
  return p;
}

// Resolves on the first change in any tool folder (or its nearest existing parent).
export function nextChange(o: Options): { changed: Promise<void>; close: () => void } {
  const watchers: FSWatcher[] = [];
  let markChanged: () => void = () => undefined;
  const changed = new Promise<void>((resolve) => {
    markChanged = resolve;
  });
  for (const folder of new Set(o.toolDirs.map(nearestExisting))) {
    try {
      watchers.push(
        watch(folder, { persistent: true }, () => {
          markChanged();
        }),
      );
    } catch {
      // unreadable: its tools are found on the next change elsewhere
    }
  }
  return {
    changed,
    close: () => {
      for (const w of watchers) w.close();
    },
  };
}

export async function main(o: Options = defaults()): Promise<never> {
  const tools = heavyTools(o.shim);
  mkdirSync(o.shims, { recursive: true });
  log.info(`keeping shims for ${tools.size} heavy tools in ${o.shims}`);
  for (;;) {
    const next = nextChange(o); // watching before the sync, so no change is missed
    sync(tools, o);
    await next.changed;
    next.close();
    await Bun.sleep(o.settleMs);
  }
}
