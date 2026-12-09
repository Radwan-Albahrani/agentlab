// The agent's MCP servers in Claude Code and Codex, and the key their relays send: the Accounts app registers the
// `docket` and `channels` servers (stdio relays in the agent image) and keeps this agent's key.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { readText, writeSecret } from '@agentlab/platform/files';
import type { Ctx } from '../../../entry/accounts/ctx.ts';
import { writeText } from '../../../utils/files.ts';
import { shQuote } from '../../../utils/shell.ts';

const NAME = 'docket'; // one of connectors.RESERVED
const RELAY = '/usr/local/bin/docket-mcp';
const CODEX_BEGIN = '# BEGIN agent-docket (managed by the Accounts app; edits are overwritten)';
const CODEX_END = '# END agent-docket';

// The agent's key (0600, made once): the relay sends it, so only this agent's chats reach its Docket tools.
export function ensureKey(ctx: Ctx): string {
  const found = (readText(ctx.paths.docketMcpKey) ?? '').trim();
  if (found) return found;
  const made = randomBytes(32).toString('hex');
  mkdirSync(dirname(ctx.paths.docketMcpKey), { recursive: true, mode: 0o700 }); // a new agent's first start
  writeSecret(ctx.paths.docketMcpKey, made);
  return made;
}

export interface Served {
  name: string;
  relay: string; // its stdio relay in the image
  begin: string;
  end: string;
  toolTimeoutS?: number; // Codex's default (60 s) is too short for a tool that waits on the host
}

export const DOCKET_SERVER: Served = { name: NAME, relay: RELAY, begin: CODEX_BEGIN, end: CODEX_END };
export const CHANNELS_SERVER: Served = {
  name: 'channels', // one of connectors.RESERVED
  relay: '/usr/local/bin/channels-mcp',
  begin: '# BEGIN agent-channels (managed by the Accounts app; edits are overwritten)',
  end: '# END agent-channels',
  toolTimeoutS: 360,
};

// Our block in Codex's config (or none); T3 hands a stdio server the chat's T3CODE_THREAD_ID, as the relay needs.
export function writeCodex(ctx: Ctx, add = true, s: Served = DOCKET_SERVER): void {
  let text = existsSync(ctx.paths.codexConfig) ? (readText(ctx.paths.codexConfig) ?? '') : '';
  const start = text.indexOf(s.begin);
  const end = text.indexOf(s.end);
  if (start !== -1 && end !== -1) text = text.slice(0, start) + text.slice(end + s.end.length);
  else if (!add) return;
  if (add) {
    const timeout = s.toolTimeoutS ? `tool_timeout_sec = ${s.toolTimeoutS}\n` : '';
    const block = `${s.begin}\n[mcp_servers.${s.name}]\ncommand = ${JSON.stringify(s.relay)}\nstartup_timeout_sec = 60\n${timeout}${s.end}`;
    text = `${text.trim() ? `${text.trim()}\n\n` : ''}${block}\n`;
  } else text = text.trim() ? `${text.trim()}\n` : '';
  Bun.TOML.parse(text); // never write a config Codex can't read
  writeText(ctx.paths.codexConfig, text);
}

// The `docket` and `channels` servers in Claude Code (user scope) and Codex, through their relays; '' or what went
// wrong. The relays ship in the agent image only: without one (the host agent) its server is removed.
export async function register(
  ctx: Ctx,
  served: readonly Served[] = [DOCKET_SERVER, CHANNELS_SERVER],
): Promise<string> {
  const why: string[] = [];
  for (const s of served) {
    const here = existsSync(s.relay);
    writeCodex(ctx, here, s);
    await ctx.sh.run(`claude mcp remove ${s.name} -s user`);
    if (!here) continue;
    const r = await ctx.sh.run(
      `claude mcp add-json ${s.name} ${shQuote(JSON.stringify({ type: 'stdio', command: s.relay }))} -s user`,
    );
    if (r.code) why.push(`Claude Code did not take the ${s.name} tools: ${r.out.slice(0, 200)}`);
  }
  return why.join('; ');
}
