// Whether an agent's owner finished onboarding: done is remembered for good, not done for 10 s, and an agent that
// doesn't answer counts as done, so a sick Accounts app never locks anyone out of T3.
import { invoke } from '@agentlab/core';
import { accounts } from '@agentlab/core/accounts';
import type { Logger } from '@agentlab/platform/log';
import { Context, Effect, Layer } from 'effect';
import { accountsAt } from '../../utils/accounts-client.ts';

export type AskDone = (agentId: string, upstream: string) => Promise<boolean>;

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

export class OnboardingClient extends Context.Service<
  OnboardingClient,
  {
    // Whether the agent's owner still has onboarding to do; an agent that can't be asked counts as done.
    readonly pending: (agentId: string, upstream: string) => Effect.Effect<boolean>;
  }
>()('agentlab/gate/sessions/OnboardingClient') {
  static layer(onboarding: Onboarding): Layer.Layer<OnboardingClient> {
    return Layer.succeed(OnboardingClient, {
      pending: (agentId, upstream) => Effect.promise(() => onboarding.pending(agentId, upstream)),
    });
  }
}
