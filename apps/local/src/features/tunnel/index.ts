// The tunnel feature: opening the way the setup chose, and checking the address it gives end to end.
import { Context, Data, Effect, Layer } from 'effect';
import { WAYS } from '@agentlab/core/local-rules';
import type { Config } from '../../utils/config.ts';
import { system } from '../../utils/paths.ts';
import { checkAddress, type Checked } from './check.ts';
import type { Opened } from './types.ts';
import { INSTALLS, lanAddress, openCloudflare, openNgrok, openTailscale, programOf } from './ways.ts';

export type { Checked, Opened };
export { checkAddress };
export * from './ways.ts';

export class TunnelFailed extends Data.TaggedError('TunnelFailed')<{ message: string }> {
  static of(message: string) {
    return new TunnelFailed({ message });
  }
}

export interface Tunnels {
  open(c: Config, said: (line: string) => void): Effect.Effect<Opened, TunnelFailed>;
  check(address: string, token: string): Effect.Effect<Checked>;
}

export class Tunnel extends Context.Service<Tunnel, Tunnels>()('local/Tunnel') {}

// Where the server listens for the way: only on this computer behind a tunnel, on the network for the network way.
export const listenHost = (c: Config): string => (c.way === 'network' ? '0.0.0.0' : '127.0.0.1');

const never = new Promise<void>(() => undefined);

async function open(c: Config, said: (line: string) => void): Promise<Opened> {
  if (c.way === 'network') {
    const lan = lanAddress();
    if (!lan) throw new Error('this computer has no private network address (10.x, 172.16-31.x, 192.168.x, 100.64.x)');
    return { address: `http://${lan}:${c.port}/mcp`, stop: () => Promise.resolve(), exited: never };
  }
  const program = programOf(c.way);
  if (!program) throw new Error(`${WAYS[c.way].title} isn't installed: ${INSTALLS[c.way].how[system()]}`);
  switch (c.way) {
    case 'tailscale':
      return openTailscale(
        program,
        c.port,
        (url) => {
          said(`approve Tailscale Funnel at ${url}`);
        },
        said,
      );
    case 'ngrok':
      return openNgrok(program, c, said);
    case 'cloudflare':
      return openCloudflare(program, c, said);
  }
}

export const TunnelLive = Layer.succeed(Tunnel, {
  open: (c, said) =>
    Effect.tryPromise({
      try: () => open(c, said),
      catch: (e) => TunnelFailed.of(e instanceof Error ? e.message : String(e)),
    }),
  check: (address, token) => Effect.promise(() => checkAddress(address, token)),
});
