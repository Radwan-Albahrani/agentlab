// docket-mcp: Docket's MCP server as Claude Code and Codex start it (stdio). It relays each message to the Accounts app
// on loopback with the agent's key and the T3 thread this chat runs in (T3CODE_THREAD_ID, which T3 sets for each
// chat); the Accounts app adds whom the thread speaks for and passes it on to the Docket service, which decides the
// tools. A message that can't be delivered gets a JSON-RPC error at once, so a chat never hangs.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { KEY_FILE, RELAY_URL, THREAD_HEADER, UNREACHABLE } from '@agentlab/contracts/mcp';

export const KEY = join(homedir(), KEY_FILE);
const TIMEOUT_MS = 120_000;

export interface Relay {
  url: string;
  key: string; // the key file's path
  fetch?: typeof fetch;
}

const DOCKET: Relay = { url: RELAY_URL, key: KEY };

function idOf(message: unknown): unknown {
  return typeof message === 'object' && message !== null && !Array.isArray(message) && 'id' in message
    ? message.id
    : undefined;
}

// One message (a line) -> the answer as a line ('' for a notification or a line that is not JSON), or a JSON-RPC
// error of our own when it couldn't be delivered.
export async function relay(line: string, thread: string, to = DOCKET): Promise<string> {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return '';
  }
  let raw = '';
  let why = '';
  try {
    const key = readFileSync(to.key, 'utf8').trim();
    const res = await (to.fetch ?? fetch)(to.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', [THREAD_HEADER]: thread },
      body: line,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) raw = (await res.text()).trim();
    else why = `Docket refused this chat (${res.status})`;
  } catch (error) {
    why = `Docket is not reachable: ${error instanceof Error ? error.message : String(error)}`;
  }
  const id = idOf(message);
  if (raw || id === undefined || id === null) return raw;
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code: UNREACHABLE, message: why } });
}

// Reads stdin line by line, one relay at a time (MCP clients wait for each answer they need).
export async function main(
  input: AsyncIterable<Uint8Array> | Iterable<Uint8Array> = Bun.stdin.stream(),
  write: (line: string) => void = (l) => process.stdout.write(l),
  thread = (process.env['T3CODE_THREAD_ID'] ?? '').trim(),
  send: (line: string, thread: string) => Promise<string> = relay,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffered = '';
  const one = async (line: string): Promise<void> => {
    const out = line.trim() ? await send(line, thread) : '';
    if (out) write(`${out}\n`);
  };
  for await (const chunk of input) {
    buffered += decoder.decode(chunk, { stream: true });
    let newline = buffered.indexOf('\n');
    while (newline >= 0) {
      await one(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf('\n');
    }
  }
  if (buffered) await one(buffered);
}
