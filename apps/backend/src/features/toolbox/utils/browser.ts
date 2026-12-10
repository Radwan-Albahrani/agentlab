// The lazy browser MCP server's options and message plumbing.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isRecord } from '@agentlab/core/json';

export type Message = Record<string, unknown>;

export interface Options {
  command: string[]; // the real server, without its config
  config: string; // its config file
  profile: string; // the browser profile it uses (unless isolated)
  cacheDir: string;
  idleS: number;
  logFile: string;
  write: (line: string) => void; // to the client
}

export function defaults(
  write: (line: string) => void,
  env: Record<string, string | undefined> = process.env,
): Options {
  const home = homedir();
  return {
    command: [join(home, '.bun', 'bin', 'playwright-mcp')],
    config: '/etc/agent/playwright-mcp.json',
    profile: join(home, '.chrome-profile'),
    cacheDir: join(home, '.cache', 'agent-browser-mcp'),
    idleS: Number(env['BROWSER_MCP_IDLE_MINUTES'] || 15) * 60,
    logFile: join(home, 'logs', 'browser-mcp.log'),
    write,
  };
}

export const DEFAULT_INIT = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'browser-mcp-lazy', version: '1' },
};
export const OWN_TIMEOUT_MS = 90_000;

export interface Handshake {
  version: string;
  config_mtime: number;
  init: Message;
  tools: Message;
}

export function isMessage(value: unknown): value is Message {
  return isRecord(value);
}
