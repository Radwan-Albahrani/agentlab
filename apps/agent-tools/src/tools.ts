// The agent's own CLIs (in its home, between image rebuilds), each moved to its newest release that has been out for
// the grace period (@agentlab/platform/releases): installed through tools.sh, then checked (it runs and reports that version).
// A failed check puts the version before back and holds the new one until a newer release is out. What runs and what
// is held is written to ~/.config/agent/tools.json, which the hub reads through the agent's summary.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readJson, writeJsonAtomic } from '@agentlab/platform/files';
import { logger } from '@agentlab/platform/log';
import {
  FEEDS,
  githubReleases,
  HoldSchema,
  npmVersions,
  pick,
  tail,
  type Feeds,
  type Hold,
  type Published,
} from '@agentlab/platform/releases';
import { z } from 'zod';

const HOME = homedir();
export const STATE = join(HOME, '.config', 'agent', 'tools.json');
const BUN_GLOBAL = join(HOME, '.bun', 'install', 'global', 'node_modules');
const ARCH = process.arch === 'arm64' ? 'aarch64' : 'x86_64';

const log = logger('tools');

export interface Ran {
  code: number;
  stdout: string;
}
export type Exec = (cmd: readonly string[]) => Promise<Ran>;

export interface Tool {
  key: string;
  label: string; // as people know it
  feed: (feeds: Feeds) => Promise<Published[]>;
  installed: (run: Exec) => Promise<string>; // '' when missing
  install: (p: Pick<Published, 'version' | 'digest'>) => string; // a tools.sh call
  versionCmd?: string; // a command that must run and name the version
  graceMs?: number; // how long a release must be out first (the 7-day rule unless set)
}

export const version = (text: string | undefined): string => /(\d+\.\d+\.\d+[\w.-]*)/.exec(text ?? '')?.[1] ?? '';

const plain = (list: Published[]): Published[] => list.filter((p) => /^\d+\.\d+\.\d+$/.test(p.version));

async function reported(run: Exec, cmd: string): Promise<string> {
  const p = await run(['bash', '-lc', `${cmd} --version 2>/dev/null | head -1`]);
  return p.code === 0 ? version(p.stdout) : '';
}

// A global package Bun installed: its version from its own package.json.
function bunPackage(key: string, pkg: string, label: string, versionCmd?: string): Tool {
  return {
    key,
    label,
    feed: async (feeds) => plain(await npmVersions(feeds, pkg)),
    installed: () => {
      try {
        const meta = JSON.parse(readFileSync(join(BUN_GLOBAL, pkg, 'package.json'), 'utf8')) as { version?: string };
        return Promise.resolve(meta.version ?? '');
      } catch {
        return Promise.resolve('');
      }
    },
    install: (p) => `bun_tool ${pkg}@${p.version}`,
    ...(versionCmd ? { versionCmd } : {}),
  };
}

export const TOOLS: Tool[] = [
  {
    key: 'claude',
    label: 'Claude Code',
    feed: async (feeds) => plain(await npmVersions(feeds, '@anthropic-ai/claude-code')),
    installed: (run) => reported(run, 'claude'),
    install: (p) => `install_claude ${p.version}`,
    versionCmd: 'claude',
  },
  {
    key: 't3',
    label: 'T3 Code',
    feed: (feeds) => githubReleases(feeds, 'pingdotgg/t3code', { pages: 3 }),
    installed: (run) => reported(run, 't3'),
    install: (p) => `install_t3 ${p.version}`,
    versionCmd: 't3',
    graceMs: 0, // the owner's call: T3 improves often, so its stable releases are taken as soon as they are out
  },
  {
    key: 'herdr',
    label: 'herdr',
    feed: (feeds) => githubReleases(feeds, 'herdrdev/herdr', { asset: `herdr-linux-${ARCH}` }),
    installed: (run) => reported(run, 'herdr'),
    install: (p) => `install_herdr ${p.version} ${p.digest?.replace(/^sha256:/, '') ?? ''}`,
    versionCmd: 'herdr',
  },
  {
    key: 'bun',
    label: 'Bun',
    feed: (feeds) => githubReleases(feeds, 'oven-sh/bun', { prefix: 'bun-v' }),
    installed: (run) => reported(run, '"${HOME}/.bun/bin/bun"'),
    install: (p) => `install_bun ${p.version}`,
    versionCmd: '"${HOME}/.bun/bin/bun"',
  },
  bunPackage('codex', '@openai/codex', 'Codex', 'codex'),
  bunPackage('playwright-mcp', '@playwright/mcp', 'Playwright MCP'),
  bunPackage('mcp-remote', 'mcp-remote', 'mcp-remote'),
  bunPackage('eas', 'eas-cli', 'EAS CLI', 'eas'),
  bunPackage('teamclaude', '@karpeleslab/teamclaude', 'TeamClaude', 'teamclaude'),
];

const State = z.object({
  at: z.number().default(0),
  versions: z.record(z.string(), z.string()).default({}),
  held: z.record(z.string(), HoldSchema.extend({ label: z.string().default('') })).default({}),
});
export type State = z.infer<typeof State>;

export function readState(path = STATE): State {
  try {
    return readJson(path, State) ?? State.parse({});
  } catch {
    return State.parse({});
  }
}

export function shell(line: string): string[] {
  return ['nice', '-n', '15', 'ionice', '-c3', 'bash', '-c', `set -u; . /etc/agent/tools.sh; write_curlrc; ${line}`];
}

// '' when the tool now runs as `want`; else what is wrong.
async function verify(run: Exec, tool: Tool, want: string): Promise<string> {
  const got = await tool.installed(run);
  if (got !== want) return `installed ${got || 'nothing'} instead of ${want}`;
  if (tool.versionCmd) {
    const said = await reported(run, tool.versionCmd);
    if (said !== want) return `\`${tool.versionCmd} --version\` says ${said || 'nothing (it does not run)'}`;
  }
  return '';
}

export type Outcome = 'current' | 'updated' | 'held' | 'failed';

// One tool to its newest aged release; a failed check rolls it back and holds that release.
export async function updateTool(
  run: Exec,
  feeds: Feeds,
  tool: Tool,
  state: State,
  now = Date.now(),
): Promise<Outcome> {
  const have = await tool.installed(run);
  const next = pick(await tool.feed(feeds), have || '0.0.0', now, tool.graceMs);
  if (have) state.versions[tool.key] = have;
  if (!next) return 'current';
  if (state.held[tool.key]?.version === next.version) return 'held';
  log.info(`${tool.label} ${have || '(missing)'} -> ${next.version}`);
  const installed = await run(shell(tool.install(next)));
  const why = installed.code === 0 ? await verify(run, tool, next.version) : `the install exited ${installed.code}`;
  if (!why) {
    state.versions[tool.key] = next.version;
    delete state.held[tool.key];
    return 'updated';
  }
  log.warn(`${tool.label} ${next.version} failed its check (${why}); back to ${have || 'nothing'}`);
  if (have) await run(shell(tool.install({ version: have })));
  const hold: Hold & { label: string } = {
    version: next.version,
    check: 'version',
    log: tail(`${why}\n${installed.stdout}`),
    at: now,
    label: tool.label,
    ...(have ? { previous: have } : {}),
  };
  state.held[tool.key] = hold;
  return 'held';
}

function save(state: State, path: string): void {
  if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomic(path, state);
}

// A T3 server that did not come back after its restart onto `bad`: `previous` installed again, `bad` held.
export async function holdT3(run: Exec, bad: string, previous: string, path = STATE): Promise<void> {
  await run(shell(`install_t3 ${previous}`));
  const state = readState(path);
  state.held['t3'] = {
    version: bad,
    previous,
    check: 'server',
    log: `T3 ${bad} did not answer on its port after the restart`,
    at: Date.now(),
    label: 'T3 Code',
  };
  state.versions['t3'] = previous;
  save(state, path);
}

// Every tool, one after another; a feed that can't be read leaves that tool as it is this round.
export async function updateAll(
  run: Exec,
  feeds: Feeds = FEEDS,
  tools: readonly Tool[] = TOOLS,
  path = STATE,
): Promise<Record<string, Outcome>> {
  const state = readState(path);
  const out: Record<string, Outcome> = {};
  await run(shell('tidy_tools'));
  for (const tool of tools) {
    try {
      out[tool.key] = await updateTool(run, feeds, tool, state);
    } catch (error) {
      log.warn(`${tool.label}: ${String(error)}`);
      out[tool.key] = 'failed';
    }
  }
  state.at = Date.now();
  save(state, path);
  return out;
}
