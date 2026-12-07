// Whether an agent's owner finished onboarding: done is remembered for good, not done for 10 s, and an agent that
// doesn't answer counts as done, so a sick Accounts app never locks anyone out of T3.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invoke } from '@agentlab/contracts';
import { accounts, KEY_HEADER, PORT } from '@agentlab/contracts/accounts';
import type { Logger } from '@agentlab/log';

export const TIMEOUT_MS = 2_000;

export type AskDone = (agentId: string, upstream: string) => Promise<boolean>;

// How to call an agent's Accounts app, with its key from `keys` (agentctl's <data>/secrets/accounts: <id>.key).
export function accountsAt(keys: string, agentId: string, upstream: string) {
  const key = /^[\w-]+$/.test(agentId) ? readFileSync(join(keys, `${agentId}.key`), 'utf8').trim() : '';
  return { base: `${upstream.replace(/\/+$/, '')}:${PORT}`, timeoutMs: TIMEOUT_MS, headers: { [KEY_HEADER]: key } };
}

export function askDone(keys: string): AskDone {
  return async (agentId, upstream) => (await invoke(accounts.onboarding, {}, accountsAt(keys, agentId, upstream))).done;
}

export class Onboarding {
  notDoneTtlMs = 10_000;
  private readonly ask: AskDone;
  private readonly log: Logger;
  private readonly done = new Set<string>();
  private readonly notDone = new Map<string, number>(); // agent id -> when we learned it (monotonic ms)

  constructor(log: Logger, ask: AskDone) {
    this.log = log;
    this.ask = ask;
  }

  async pending(agentId: string, upstream: string): Promise<boolean> {
    if (this.done.has(agentId)) return false;
    const seen = this.notDone.get(agentId);
    if (seen !== undefined && performance.now() - seen < this.notDoneTtlMs) return true;
    let done: boolean;
    try {
      done = await this.ask(agentId, upstream);
    } catch (error) {
      this.log.warn(`onboarding state of ${agentId} unknown: ${String(error)}`);
      return false;
    }
    if (done) {
      this.done.add(agentId);
      this.notDone.delete(agentId);
    } else {
      this.notDone.set(agentId, performance.now());
    }
    return !done;
  }
}
