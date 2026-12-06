// Code mode, opt-in per agent (a switch on the hub's Sign-ins page, off by default): one more MCP server, `code`, in
// front of this agent's own connectors, so the model can run many tool calls as one TypeScript script in pctx's Deno
// sandbox (no files, environment, network or processes: only the connectors' functions). The direct tools stay. This
// module owns the switch: the setting, the `code` server in Claude Code and Codex, the service that serves it
// (codeservice.ts, supervisord's `code-mode`) and the notes that say when to use it.
import { existsSync } from 'node:fs';
import * as codeservice from './codeservice.ts';
import type { Ctx } from './ctx.ts';
import { isRecord, readJsonLoose, readText, writeText } from './files.ts';
import { shQuote } from './shell.ts';
import { supervise } from './supervisor.ts';

const NAME = 'code'; // one of connectors.RESERVED
const SERVICE = 'code-mode';
const CODEX_BEGIN = '# BEGIN agent-code-mode (managed by the Accounts page; edits are overwritten)';
// our block, and any [mcp_servers.code] table left after `codex mcp` rewrote the file without our markers
const CODEX_OURS = [
  /\n?# BEGIN agent-code-mode[\s\S]*?# END agent-code-mode\n?/g,
  new RegExp(String.raw`^\[mcp_servers\.${NAME}(\.[^\]]+)?\]\n(?:(?![\[#])[^\n]*\n?)*`, 'gm'),
];

// settings.json holds the owner's agent settings (agent-config reads code_mode there for the notes).
export function settings(ctx: Ctx): Record<string, unknown> {
  const got = readJsonLoose(ctx.paths.settings);
  return isRecord(got) ? got : {};
}

export function on(ctx: Ctx): boolean {
  return settings(ctx)['code_mode'] === true;
}

// Before T3 0.1.14: saves the setting, starts or stops the service, adds or removes the `code` server in Claude Code
// and Codex, and rewrites the agent's notes (they say when to use it); '' or what went wrong. From 0.1.14 T3 has the
// `code` server and its switch (t3mcp.ts).
export async function turn(ctx: Ctx, want: boolean): Promise<string> {
  writeCodex(ctx, want);
  await ctx.sh.run(`claude mcp remove ${NAME} -s user`);
  if (want) {
    const server = { type: 'http', url: codeservice.URL };
    const r = await ctx.sh.run(`claude mcp add-json ${NAME} ${shQuote(JSON.stringify(server))} -s user`);
    if (r.code) {
      await set(ctx, want);
      return `Claude Code did not take the code tool: ${r.out.slice(0, 200)}`;
    }
  }
  return set(ctx, want);
}

// Saves the setting, starts or stops the service and rewrites the agent's notes; '' or what went wrong.
export async function set(ctx: Ctx, want: boolean): Promise<string> {
  writeText(ctx.paths.settings, JSON.stringify({ ...settings(ctx), code_mode: want }, null, 1));
  await supervise(ctx, SERVICE, want);
  const notes = await ctx.sh.run(`agent-config notes ${shQuote(ctx.env.agentId)}`);
  return notes.code ? `The agent notes were not updated: ${notes.out.slice(0, 200)}` : '';
}

// T3 has the `code` server now: ours leaves Claude Code and Codex.
export async function unregister(ctx: Ctx): Promise<void> {
  writeCodex(ctx, false);
  await ctx.sh.run(`claude mcp remove ${NAME} -s user`);
}

// The service runs exactly while code mode is on (the Accounts app makes it so at start too).
export function follow(ctx: Ctx): Promise<void> {
  return supervise(ctx, SERVICE, on(ctx));
}

export function writeCodex(ctx: Ctx, want: boolean): void {
  if (!want && !existsSync(ctx.paths.codexConfig)) return;
  let text = readText(ctx.paths.codexConfig) ?? '';
  for (const ours of CODEX_OURS) text = text.replace(ours, '\n');
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  if (want) {
    const block = [
      CODEX_BEGIN,
      `[mcp_servers.${NAME}]`,
      `url = ${JSON.stringify(codeservice.URL)}`,
      '# END agent-code-mode',
    ];
    text = (text ? `${text}\n\n` : '') + block.join('\n');
  }
  Bun.TOML.parse(text); // never write a config Codex can't read
  writeText(ctx.paths.codexConfig, `${text}\n`);
}

// The service's command: it runs only while code mode is on.
export async function serve(ctx: Ctx, run: (ctx: Ctx) => Promise<unknown> = codeservice.serve): Promise<boolean> {
  if (!on(ctx)) {
    ctx.log.error('Code mode is off: the Sign-ins page turns it on.');
    return false;
  }
  await run(ctx);
  return true;
}
