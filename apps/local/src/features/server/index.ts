// The server feature: the MCP server for the chosen level, behind the token, over streamable HTTP.
import { Context, Data, Effect, Layer } from 'effect';
import { startBridge, type Bridge, type BridgeOptions } from './utils/bridge.ts';
import { errorText } from '@agentlab/platform/utils/text';

export type { Bridge, BridgeOptions };
export { startBridge };
export { serverCommand, telemetryOff, PACKAGES } from './utils/command.ts';
export { tokenMatches } from './utils/token.ts';

export class ServerFailed extends Data.TaggedError('ServerFailed')<{ message: string }> {
  static of(message: string) {
    return new ServerFailed({ message });
  }
}

export interface Servers {
  start(o: BridgeOptions): Effect.Effect<Bridge, ServerFailed>;
}

export class Server extends Context.Service<Server, Servers>()('local/Server') {}

export const ServerLive = Layer.succeed(Server, {
  start: (o) =>
    Effect.tryPromise({
      try: () => startBridge(o),
      catch: (e) => {
        const why = errorText(e);
        return ServerFailed.of(
          /EADDRINUSE|in use/i.test(why) ? `port ${o.port} is in use by another program` : `could not listen: ${why}`,
        );
      },
    }),
});

// A port nothing listens on yet, from `from` up.
export function freePort(from: number, host = '127.0.0.1'): number {
  for (let port = from; port < from + 100; port += 1) {
    try {
      const probe = Bun.serve({ hostname: host, port, fetch: () => new Response() });
      void probe.stop(true);
      return port;
    } catch {
      // taken: the next one
    }
  }
  throw new Error(`no free port from ${from} to ${from + 99}`);
}
