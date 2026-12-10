// The stdio MCP relay Claude Code and Codex start inside the agent: `docket-mcp` (DOCKET) and `channels-mcp` (CHANNELS)
// are this one relay, to two routes. It relays each message to the Accounts app on loopback with the agent's key and
// the T3 thread this chat runs in (T3CODE_THREAD_ID, which T3 sets for each chat); the Accounts app adds whom the
// thread speaks for and passes it on to the Docket service, which decides the tools. A message that can't be
// delivered gets a JSON-RPC error at once, so a chat never hangs. `StdioRelay` is the service; `relay` and `main` are
// its promise forms.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CHANNELS_RELAY_URL, KEY_FILE, RELAY_URL, THREAD_HEADER, UNREACHABLE } from '@agentlab/core/mcp';
import { writeOut } from '@agentlab/platform/io/stdio';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';

export const KEY = join(homedir(), KEY_FILE);
const TIMEOUT_MS = 120_000;

export interface Relay {
  url: string;
  key: string; // the key file's path
  fetch?: typeof fetch;
  name?: string; // whose tools, in the errors a chat reads (Docket)
  timeoutMs?: number;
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

export interface StdioRelayApi {
  // one message (a line) -> the answer as a line ('' for a notification or a line that is not JSON), or a JSON-RPC
  // error of our own when it couldn't be delivered
  relay(line: string, thread: string, to?: Relay): Effect.Effect<string>;
  // reads stdin line by line, one relay at a time (MCP clients wait for each answer they need)
  main(to?: Relay, wiring?: Partial<Wiring>): Effect.Effect<void>;
}

export class StdioRelay extends Context.Service<StdioRelay, StdioRelayApi>()('agentlab/StdioRelay') {
  static make(): StdioRelayApi {
    const relay = (line: string, thread: string, to = DOCKET): Effect.Effect<string> =>
      Effect.gen(function* relaying() {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return '';
        }
        const name = to.name ?? 'Docket';
        const sent = yield* Effect.tryPromise({
          try: async () => {
            const key = readFileSync(to.key, 'utf8').trim();
            const res = await (to.fetch ?? fetch)(to.url, {
              method: 'POST',
              headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', [THREAD_HEADER]: thread },
              body: line,
              signal: AbortSignal.timeout(to.timeoutMs ?? TIMEOUT_MS),
            });
            return res.ok
              ? { raw: (await res.text()).trim(), why: '' }
              : { raw: '', why: `${name} refused this chat (${res.status})` };
          },
          catch: (error) => error,
        }).pipe(
          Effect.catch((error) => Effect.succeed({ raw: '', why: `${name} is not reachable: ${errorText(error)}` })),
        );
        const id = idOf(message);
        if (sent.raw || id === undefined || id === null) return sent.raw;
        return JSON.stringify({ jsonrpc: '2.0', id, error: { code: UNREACHABLE, message: sent.why } });
      });
    return {
      relay,
      main: (to = DOCKET, wiring = {}) =>
        Effect.promise(async () => {
          const input = wiring.input ?? Bun.stdin.stream();
          const write = wiring.write ?? writeOut;
          const thread = wiring.thread ?? (process.env['T3CODE_THREAD_ID'] ?? '').trim();
          const send = wiring.send ?? ((line: string, id: string) => Effect.runPromise(relay(line, id, to)));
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
        }),
    };
  }

  static layer: Layer.Layer<StdioRelay> = Layer.sync(StdioRelay, () => StdioRelay.make());
}

const stdio = StdioRelay.make();

export const relay = (line: string, thread: string, to = DOCKET): Promise<string> =>
  Effect.runPromise(stdio.relay(line, thread, to));

export const main = (
  to: Relay = DOCKET,
  input?: Wiring['input'],
  write?: Wiring['write'],
  thread?: string,
  send?: Wiring['send'],
): Promise<void> =>
  Effect.runPromise(
    stdio.main(to, {
      ...(input ? { input } : {}),
      ...(write ? { write } : {}),
      ...(thread === undefined ? {} : { thread }),
      ...(send ? { send } : {}),
    }),
  );
