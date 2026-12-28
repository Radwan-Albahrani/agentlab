// The Accounts app's routes for the `notify` command, with the agent's Accounts key.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { client } from '@agentlab/core';
import { KEY_HEADER, PORT } from '@agentlab/core/accounts';
import { notifyOwner } from '@agentlab/core/notify';
import { Context, Effect, Layer } from 'effect';
import { accountsAddress } from './utils/address.ts';
import type { NotifyCalls } from './utils/command.ts';

export class NotifyOwnerClient extends Context.Service<
  NotifyOwnerClient,
  {
    // the calls, with the key in `home`'s config (the user's home by default)
    readonly calls: (home?: string) => Effect.Effect<NotifyCalls>;
  }
>()('agentlab/notify/NotifyOwnerClient', {
  make: Effect.sync(() => ({
    calls: (home = process.env['HOME'] ?? homedir()) =>
      Effect.sync(() => {
        let key = '';
        try {
          key = readFileSync(join(home, '.config', 'agent', 'accounts-key'), 'utf8').trim();
        } catch {
          // no key: the Accounts app refuses the call
        }
        return client(notifyOwner, {
          base: `http://${accountsAddress(process.env['ACCOUNTS_BIND'])}:${PORT}`,
          timeoutMs: 10_000,
          headers: { [KEY_HEADER]: key },
        });
      }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
