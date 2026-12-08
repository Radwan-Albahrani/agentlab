// The tunnel feature: a quick tunnel to the server (its program fetched when missing), and the end-to-end check of the
// address the agent will use.
import { Context, Data, Effect, Layer } from 'effect';
import type { Config } from '../../utils/config.ts';
import { checkAddress, type Checked } from './utils/check.ts';
import { ensureCloudflared } from './utils/cloudflared.ts';
import { openQuick } from './utils/quick.ts';
import type { Opened } from './types.ts';
import { errorText } from '@agentlab/platform/utils/text';

export type { Checked, Opened };
export { checkAddress };
export { CLOUDFLARED_VERSION, ensureCloudflared } from './utils/cloudflared.ts';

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

async function open(c: Config, said: (line: string) => void): Promise<Opened> {
  return openQuick(await ensureCloudflared(said), c.port, said);
}

export const TunnelLive = Layer.succeed(Tunnel, {
  open: (c, said) =>
    Effect.tryPromise({
      try: () => open(c, said),
      catch: (e) => TunnelFailed.of(errorText(e)),
    }),
  check: (address, token) => Effect.promise(() => checkAddress(address, token)),
});
