// The code index, on in every agent unless its owner turns it off (a switch on the hub's Sign-ins page): repowise, baked
// into the image (agentctl installs the host agent's), serves an index of the agent's T3 project repositories over MCP,
// so the model asks where-is and who-calls questions instead of reading files to find out. This module owns the
// switch: the setting, the `repowise` server in Claude Code and Codex, and the notes that tell the model to use it.
// Indexing is codeindex-job.ts.
import { existsSync, statSync } from 'node:fs';
import { settings } from './codemode.ts';
import type { Ctx } from './ctx.ts';
import { readText, writeText } from './files.ts';
import { shQuote } from './shell.ts';

export const NAME = 'repowise';
// offline (no telemetry, no update check) and writing nothing outside its index (the image's ENV has the REPOWISE_ ones)
export const ENV: Record<string, string> = {
  REPOWISE_TELEMETRY_DISABLED: '1',
  DO_NOT_TRACK: '1',
  REPOWISE_OFFLINE: '1',
  REPOWISE_SKIP_EDITOR_SETUP: '1',
};
// Only the tools that answer where-is and who-calls from the index: ~1k tokens of definitions in every chat, where
// Claude Code's default ten took ~3.6k. get_answer is left out: the index is built without a model, so it only guesses
// files; the health, risk and dead-code tools don't find code.
export const ARGS = ['mcp', '--tools', 'search_codebase,get_context,get_symbol'];
const CODEX_BEGIN = '# BEGIN agent-code-index (managed by the Accounts page; edits are overwritten)';
// our block, and any [mcp_servers.repowise] table left after `codex mcp` rewrote the file without our markers
const CODEX_OURS = [
  /\n?# BEGIN agent-code-index[\s\S]*?# END agent-code-index\n?/g,
  new RegExp(String.raw`^\[mcp_servers\.${NAME}(\.[^\]]+)?\]\n(?:(?![\[#])[^\n]*\n?)*`, 'gm'),
];

// On unless the owner turned it off.
export function on(ctx: Ctx): boolean {
  return settings(ctx)['code_index'] !== false;
}

// Whether repowise is there to run (the host agent's comes with agentctl's setup, and may not have installed yet).
export function installed(ctx: Ctx): boolean {
  return existsSync(ctx.env.repowise);
}

const versions = new Map<string, string | null>(); // the binary's path, size and time -> what --version printed

// What `repowise --version` prints (its version number), or null when it is missing or does not start; asked again
// only once the binary changes.
export async function version(ctx: Ctx): Promise<string | null> {
  let key;
  try {
    const s = statSync(ctx.env.repowise);
    key = `${ctx.env.repowise}\0${s.size}\0${s.mtimeMs}`;
  } catch {
    return null;
  }
  const known = versions.get(key);
  if (known !== undefined) return known;
  const r = await ctx.sh.exec([ctx.env.repowise, '--version'], { timeoutMs: 60_000 });
  const out = r.stdout.trim();
  const found = r.code === 0 ? (/\d+\.\d+\.\d+\S*/.exec(out)?.[0] ?? out) : null;
  versions.set(key, found);
  return found;
}

// For tests: forgets what --version printed.
export function forgetVersions(): void {
  versions.clear();
}

// Why repowise can't run here (missing, or does not start), or ''.
export async function problem(ctx: Ctx): Promise<string> {
  if (!installed(ctx)) return `repowise is not installed at ${ctx.env.repowise}`;
  return (await version(ctx)) === null ? `repowise at ${ctx.env.repowise} does not start` : '';
}

// Adds or removes the `repowise` server in Claude Code and Codex, never one whose binary is missing or does not start;
// '' or what went wrong.
export async function register(ctx: Ctx, want: boolean): Promise<string> {
  const why = want ? await problem(ctx) : '';
  const serve = want && !why;
  writeCodex(ctx, serve);
  await ctx.sh.run(`claude mcp remove ${NAME} -s user`);
  if (want && !serve) return `The code index waits: ${why}`;
  if (!serve) return '';
  const server = { type: 'stdio', command: ctx.env.repowise, args: ARGS, env: ENV };
  const r = await ctx.sh.run(`claude mcp add-json ${NAME} ${shQuote(JSON.stringify(server))} -s user`);
  return r.code ? `Claude Code did not take the code index: ${r.out.slice(0, 200)}` : '';
}

// Saves the setting, registers or removes the server, and rewrites the agent's notes; '' or what went wrong. The index
// job looks at the setting itself, so turning it off also stops the indexing (the indexes stay on disk).
export async function turn(ctx: Ctx, want: boolean): Promise<string> {
  writeText(ctx.paths.settings, JSON.stringify({ ...settings(ctx), code_index: want }, null, 1));
  const why = await register(ctx, want);
  if (why) return why;
  const notes = await ctx.sh.run(`agent-config notes ${shQuote(ctx.env.agentId)}`);
  return notes.code ? `The agent notes were not updated: ${notes.out.slice(0, 200)}` : '';
}

// At start: both CLIs serve it exactly while it is on (on by default, so every agent gets it).
export async function follow(ctx: Ctx): Promise<void> {
  const why = await register(ctx, on(ctx));
  if (why) ctx.log.warn(why);
}

// A check that registers or removes the server again once repowise appears, goes or stops starting (the host agent's is
// installed by agentctl, maybe after its Accounts app started); the index loop runs it every minute.
export function followInstalled(ctx: Ctx): () => Promise<void> {
  let had: string | undefined;
  return async () => {
    const now = await problem(ctx);
    had ??= now;
    if (now === had) return;
    had = now;
    const why = await register(ctx, on(ctx));
    if (why) ctx.log.warn(why);
  };
}

export function writeCodex(ctx: Ctx, want: boolean): void {
  if (!want && !existsSync(ctx.paths.codexConfig)) return;
  let text = readText(ctx.paths.codexConfig) ?? '';
  for (const ours of CODEX_OURS) text = text.replace(ours, '\n');
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  if (want) {
    const env = Object.entries(ENV).map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
    const block = [
      CODEX_BEGIN,
      `[mcp_servers.${NAME}]`,
      `command = ${JSON.stringify(ctx.env.repowise)}`,
      `args = ${JSON.stringify(ARGS)}`,
      `env = { ${env.join(', ')} }`,
      'startup_timeout_sec = 30',
      '# END agent-code-index',
    ];
    text = (text ? `${text}\n\n` : '') + block.join('\n');
  }
  Bun.TOML.parse(text); // never write a config Codex can't read
  writeText(ctx.paths.codexConfig, `${text}\n`);
}
