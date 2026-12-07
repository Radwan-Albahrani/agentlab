// The gate's half of "Open T3" (the hub's t3open.ts): on the cluster domain the gate serves pages on T3's own host, so
// /_agentlab/t3/<id> can check the owner's T3 session cookie and, when T3 doesn't know this browser, pair it here with
// a one-time credential from the agent's Accounts app before sending it on to the chat.
import { invoke } from '@agentlab/contracts';
import { accounts } from '@agentlab/contracts/accounts';
import type { Logger } from '@agentlab/log';
import { signIn, T3_PORT, type Browser, type Io } from '@agentlab/t3/auth';
import { Effect } from 'effect';
import { accountsAt } from './onboarding.ts';

export type Mint = (agentId: string, upstream: string) => Promise<string>;

export interface T3Web {
  mint: Mint;
  io: Io; // tests: a fake T3
}

export function askPair(keys: string): Mint {
  return async (agentId, upstream) => {
    const made = await invoke(
      accounts.pair,
      { kind: 'browser', label: 'Browser', host: '' },
      { ...accountsAt(keys, agentId, upstream), timeoutMs: 30_000 },
    );
    if (!made.available) throw new Error(made.reason);
    return made.token;
  };
}

// T3's Set-Cookie for a browser paired now, [] when it is signed in already or T3 can't be asked (it then shows its
// own pairing page).
export async function signInT3(t3: T3Web, log: Logger, agentId: string, upstream: string, browser: Browser) {
  const base = `${upstream.replace(/\/+$/, '')}:${T3_PORT}`;
  try {
    return await Effect.runPromise(signIn(base, browser, () => t3.mint(agentId, upstream), t3.io));
  } catch (error) {
    log.warn(`opened ${agentId}'s T3 without signing in: ${error instanceof Error ? error.message : ''}`);
    return [];
  }
}
