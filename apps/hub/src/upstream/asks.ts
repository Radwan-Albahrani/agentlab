// Each companion's API (contracts' `hubCompanion` and `jobs`, on its agent's network): what the hub asks it to do, and
// its background jobs, which its owner sees and retries from the hub. An ask is one `ask` job in the hub's queue first
// (queue.ts), so one the companion can't take now is retried, and fails with its reason when out of tries.
import { client, CallError, type Client, type ClientOptions } from '@agentlab/contracts';
import { hubCompanion, type HubAsk } from '@agentlab/contracts/hub-companion';
import { jobs, type JobState, type JobView } from '@agentlab/contracts/jobs';
import { Refusal } from '../store/files.ts';

export { HubAsk } from '@agentlab/contracts/hub-companion';

// Where an ask reaches its companion; `id` makes a resent one a no-op there.
export interface AskBox {
  give(companion: string, id: string, ask: HubAsk): Promise<void>;
}

export class CompanionApi implements AskBox {
  private readonly urlOf: (companion: string) => string;
  private readonly keyOf: (companion: string) => string;
  private readonly fetcher: typeof fetch | undefined;

  constructor(urlOf: (companion: string) => string, keyOf: (companion: string) => string, fetcher?: typeof fetch) {
    this.urlOf = urlOf;
    this.keyOf = keyOf;
    this.fetcher = fetcher;
  }

  private options(companion: string, timeoutMs: number): ClientOptions {
    return {
      base: this.urlOf(companion),
      headers: { authorization: `Bearer ${this.keyOf(companion)}` },
      timeoutMs,
      ...(this.fetcher ? { fetch: this.fetcher } : {}),
    };
  }

  // Throws while the companion can't take it (the job then tries again).
  async give(companion: string, id: string, ask: HubAsk): Promise<void> {
    await client(hubCompanion, this.options(companion, 15_000)).ask({ id, ask });
  }

  // The companion's jobs API (the Jobs page's list and controls); the caller scopes it to the companion's owner first.
  jobsApi(companion: string): Client<typeof jobs> {
    return client(jobs, this.options(companion, 15_000));
  }

  // The companion's background jobs as it serves them; none when it doesn't answer.
  async jobs(companion: string, state?: JobState): Promise<JobView[]> {
    try {
      return (await client(jobs, this.options(companion, 10_000)).list(state ? { state } : {})).jobs;
    } catch {
      return [];
    }
  }

  // Retries or dismisses one of the companion's failed jobs.
  async job(companion: string, act: 'retry' | 'dismiss', queue: string, id: string): Promise<void> {
    try {
      await client(jobs, this.options(companion, 10_000))[act]({ queue, id });
    } catch (error) {
      if (error instanceof CallError && error.status >= 400 && error.status < 500)
        throw new Refusal(error.message, { cause: error });
      throw new Refusal(`${companion} is not reachable right now.`, { cause: error });
    }
  }
}
