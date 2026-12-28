// The stdio MCP relay Claude Code and Codex start inside the agent: `docket-mcp` (DOCKET) and `channels-mcp` (CHANNELS)
// are this one relay, to two routes. It relays each message to the Accounts app on loopback with the agent's key and
// the T3 thread this chat runs in (T3CODE_THREAD_ID, which T3 sets for each chat); the Accounts app adds whom the
// thread speaks for and passes it on to the Docket service, which decides the tools. A message that can't be
// delivered gets a JSON-RPC error at once, so a chat never hangs. `relay` and `main` are the relay as plain async code;
// `StdioRelay` is the service over them.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CHANNELS_RELAY_URL, KEY_FILE, RELAY_URL, THREAD_HEADER, UNREACHABLE } from '@agentlab/core/mcp';
import { writeOut } from '@agentlab/platform/io/stdio';
import { errorText } from '@agentlab/core/text-rules';
import { Context, Effect, Layer } from 'effect';

export const KEY = join(homedir(), KEY_FILE);
const TIMEOUT_MS = 120_000;
// A chat that starts while a service restarts would show its tools as failed for good: its first message is tried again
// this long (the chat apps give a server 30 seconds).
const START_MS = 15_000;
const START_RETRY_MS = 500;

export interface Relay {
  url: string;
  key: string; // the key file's path
  fetch?: typeof fetch;
  name?: string; // whose tools, in the errors a chat reads (Docket)
  timeoutMs?: number;
  startMs?: number;
}

export const DOCKET: Relay = { url: RELAY_URL, key: KEY };
// the channels tools wait on the host, which may take minutes to change the cluster
export const CHANNELS: Relay = { url: CHANNELS_RELAY_URL, key: KEY, name: 'The channels service', timeoutMs: 340_000 };

function idOf(message: unknown): unknown {
  return typeof message === 'object' && message !== null && !Array.isArray(message) && 'id' in message
    ? message.id
    : undefined;
}

// What a relay reads and writes: the lines in, the lines out, the T3 thread, and what answers one line.
export interface Wiring {
  input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  write: (line: string) => void;
  thread: string;
  send: (line: string, thread: string) => Promise<string>;
}

// Whether the answer says the service behind it is not there yet (rpcError's `notYet`).
function notYet(raw: string): boolean {
  const answer = raw ? (JSON.parse(raw) as { error?: { data?: { notYet?: boolean } } }) : {};
  return answer.error?.data?.notYet === true;
}

// one message (a line) -> the answer as a line ('' for a notification or a line that is not JSON), or a JSON-RPC
// error of our own when it couldn't be delivered
export const relay = async (line: string, thread: string, to = DOCKET): Promise<string> => {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return '';
  }
  const name = to.name ?? 'Docket';
  const starts = (message as { method?: unknown } | null)?.method === 'initialize';
  const until = starts ? Date.now() + (to.startMs ?? START_MS) : 0;
  let sent = await deliver(line, thread, to, name);
  while (Date.now() < until && (sent.later || notYet(sent.raw))) {
    await sleep(START_RETRY_MS);
    sent = await deliver(line, thread, to, name);
  }
  const id = idOf(message);
  if (sent.raw || id === undefined || id === null) return sent.raw;
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code: UNREACHABLE, message: sent.why } });
};

// One try at a message: the answer, or why there is none. later: the service may only be restarting.
async function deliver(line: string, thread: string, to: Relay, name: string) {
  try {
    const key = readFileSync(to.key, 'utf8').trim();
    const res = await (to.fetch ?? fetch)(to.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', [THREAD_HEADER]: thread },
      body: line,
      signal: AbortSignal.timeout(to.timeoutMs ?? TIMEOUT_MS),
    });
    if (!res.ok) return { raw: '', why: `${name} refused this chat (${res.status})`, later: false };
    return { raw: (await res.text()).trim(), why: '', later: false };
  } catch (error) {
    return { raw: '', why: `${name} is not reachable: ${errorText(error)}`, later: true };
  }
}

// reads stdin line by line, one relay at a time (MCP clients wait for each answer they need)
export const main = async (
  to: Relay = DOCKET,
  wiredInput?: Wiring['input'],
  wiredWrite?: Wiring['write'],
  wiredThread?: string,
  wiredSend?: Wiring['send'],
): Promise<void> => {
  const input = wiredInput ?? Bun.stdin.stream();
  const write = wiredWrite ?? writeOut;
  const thread = wiredThread ?? (process.env['T3CODE_THREAD_ID'] ?? '').trim();
  const send = wiredSend ?? ((line: string, id: string) => relay(line, id, to));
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
};

export interface StdioRelayApi {
  relay(line: string, thread: string, to?: Relay): Effect.Effect<string>;
  main(to?: Relay, wiring?: Partial<Wiring>): Effect.Effect<void>;
}

export class StdioRelay extends Context.Service<StdioRelay, StdioRelayApi>()('agentlab/StdioRelay') {
  static make(): StdioRelayApi {
    return {
      relay: (line, thread, to) => Effect.promise(() => relay(line, thread, to)),
      main: (to, wiring = {}) => Effect.promise(() => main(to, wiring.input, wiring.write, wiring.thread, wiring.send)),
    };
  }

  static layer: Layer.Layer<StdioRelay> = Layer.sync(StdioRelay, () => StdioRelay.make());
}
