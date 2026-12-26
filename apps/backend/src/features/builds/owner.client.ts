// The Accounts app's routes for the `shared-build` command, with the agent's Accounts key.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { client, type Client } from '@agentlab/core';
import { KEY_HEADER, PORT } from '@agentlab/core/accounts';
import { agentBuilds } from '@agentlab/core/builds';
import { Context, Effect, Layer } from 'effect';
import { accountsAddress } from '@/features/notify/index.ts';

export type BuildsCalls = Client<typeof agentBuilds>;

export class BuildsOwnerClient extends Context.Service<
  BuildsOwnerClient,
  { readonly calls: (home?: string) => Effect.Effect<BuildsCalls> }
>()('agentlab/builds/BuildsOwnerClient', {
  make: Effect.sync(() => ({
    calls: (home = process.env['HOME'] ?? homedir()) =>
      Effect.sync(() => {
        let key = '';
        try {
          key = readFileSync(join(home, '.config', 'agent', 'accounts-key'), 'utf8').trim();
        } catch {
          // no key: the Accounts app refuses the call
        }
        return client(agentBuilds, {
          base: `http://${accountsAddress(process.env['ACCOUNTS_BIND'])}:${PORT}`,
          timeoutMs: 35 * 60_000, // a big file moves while the call waits
          headers: { [KEY_HEADER]: key },
          // Bun's fetch gives up after five quiet minutes on its own
          fetch: ((url: string, init: RequestInit) =>
            fetch(url, { ...init, timeout: false } as RequestInit)) as typeof fetch,
        });
      }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
