// Each agent's Accounts app (contracts' `accounts`, :8790 on the agent's network): its card, its Accounts page and
// buttons. The hub scopes every call to the agent's owner before it makes it. An agent's card is slow to make (CLI
// calls), so the hub keeps each answer: one younger than SUMMARY_FRESH is used as is, one younger than SUMMARY_KEEP
// answers at once while a new one is fetched behind it; any change made through the hub drops it.
import { client, CallError, type Client, type Input, type Output } from '@agentlab/core';
import { accounts, KEY_HEADER, type Summary } from '@agentlab/core/accounts';
import { jobs, type JobState, type JobView } from '@agentlab/core/jobs';
import { watchOwner } from '@agentlab/core/watch';
import { runtime, type Activity, type WatchAsk, type Watched } from '@agentlab/core/runtime';
import { Refusal } from '../../utils/answer.ts';

export const SUMMARY_FRESH = 15_000; // ms
export const SUMMARY_KEEP = 600_000; // ms
export const ASKS_TIMEOUT = 2_000; // ms: an agent that hangs never holds the menu's Needs you number

type Calls = typeof accounts;
export type { Summary };

interface Kept {
  asked: number; // when it was asked for
  summary: Summary | null;
}

export class Agents {
  private readonly urlOf: (agent: string) => string;
  private readonly keyOf: (agent: string) => string;
  private readonly fetcher: typeof fetch | undefined;
  private readonly kept = new Map<string, Kept>();
  private readonly forgotten = new Map<string, number>(); // agent -> when its kept summary was dropped
  private readonly refreshing = new Map<string, Promise<Summary | null>>();
  private readonly asks = new Map<string, { asked: number; n: number }>(); // agent -> its PR watches' asks
  private readonly asksDropped = new Map<string, number>();
  private readonly counting = new Map<string, Promise<number>>();
  asksTimeoutMs = ASKS_TIMEOUT;

  constructor(urlOf: (agent: string) => string, keyOf: (agent: string) => string, fetcher?: typeof fetch) {
    this.urlOf = urlOf;
    this.keyOf = keyOf;
    this.fetcher = fetcher;
  }

  // Each call carries the agent's Accounts key: the companions on its network have none.
  private options(agent: string, timeoutMs: number) {
    return {
      base: this.urlOf(agent),
      timeoutMs,
      headers: { [KEY_HEADER]: this.keyOf(agent) },
      ...(this.fetcher ? { fetch: this.fetcher } : {}),
    };
  }

  private api(agent: string, timeoutMs = 60_000): Client<Calls> {
    return client(accounts, this.options(agent, timeoutMs));
  }

  // A read of the agent's: an agent that doesn't answer, or answers with an error, is "not reachable".
  async get<K extends keyof Calls>(agent: string, call: K, input: Input<Calls[K]>): Promise<Output<Calls[K]>> {
    try {
      const fn = this.api(agent)[call] as (i: Input<Calls[K]>) => Promise<Output<Calls[K]>>;
      return await fn(input);
    } catch (error) {
      throw new Refusal(`${agent} is not reachable right now.`, { cause: error });
    }
  }

  // A change on the agent's: its refusal carries its why; no answer is "not reachable". Its card is dropped.
  async post<K extends keyof Calls>(agent: string, call: K, input: Input<Calls[K]>): Promise<Output<Calls[K]>> {
    try {
      const fn = this.api(agent)[call] as (i: Input<Calls[K]>) => Promise<Output<Calls[K]>>;
      return await fn(input);
    } catch (error) {
      if (error instanceof CallError && error.status !== 0 && error.status !== 502) {
        throw new Refusal(error.message || 'That did not work.', { cause: error });
      }
      throw new Refusal(`${agent} is not reachable right now.`, { cause: error });
    } finally {
      this.forget(agent);
    }
  }

  private fetchSummary(agent: string): Promise<Summary | null> {
    const running = this.refreshing.get(agent);
    if (running) return running;
    const asked = performance.now();
    const made = this.api(agent)
      .summary({})
      .then(
        (s) => s,
        () => null,
      )
      .then((s) => {
        if (asked >= (this.forgotten.get(agent) ?? -Infinity)) this.kept.set(agent, { asked, summary: s });
        return s;
      })
      .finally(() => {
        this.refreshing.delete(agent);
      });
    this.refreshing.set(agent, made);
    return made;
  }

  // The agent's card data (null when it does not answer), kept as SUMMARY_FRESH and SUMMARY_KEEP say.
  async summary(agent: string): Promise<Summary | null> {
    const kept = this.kept.get(agent);
    const age = kept ? performance.now() - kept.asked : Infinity;
    if (kept && age < SUMMARY_FRESH) return kept.summary;
    if (kept && age < SUMMARY_KEEP) {
      void this.fetchSummary(agent);
      return kept.summary;
    }
    return this.fetchSummary(agent);
  }

  async summaries(agents: string[]): Promise<Map<string, Summary | null>> {
    const answers = await Promise.all(agents.map((a) => this.summary(a)));
    return new Map(agents.map((a, i) => [a, answers[i] ?? null]));
  }

  // The agent's background jobs as it serves them (contracts' `jobs`); none when it doesn't answer.
  async jobs(agent: string, state?: JobState): Promise<JobView[]> {
    try {
      const api = client(jobs, this.options(agent, 10_000));
      return (await api.list(state ? { state } : {})).jobs;
    } catch {
      return [];
    }
  }

  // The agent's jobs API (the Jobs page's list and controls); the caller scopes it to the agent's owner first.
  jobsApi(agent: string): Client<typeof jobs> {
    return client(jobs, this.options(agent, 15_000));
  }

  // Retries or dismisses one of the agent's failed jobs.
  async job(agent: string, act: 'retry' | 'dismiss', queue: string, id: string): Promise<void> {
    try {
      const api = client(jobs, this.options(agent, 10_000));
      await api[act]({ queue, id });
    } catch (error) {
      if (error instanceof CallError && error.status >= 400 && error.status < 500)
        throw new Refusal(error.message, { cause: error });
      throw new Refusal(`${agent} is not reachable right now.`, { cause: error });
    }
  }

  // The agent's PR watches (contracts' `watchOwner`): its read is "not reachable" when it doesn't answer.
  async watches(agent: string): Promise<Output<typeof watchOwner.list>> {
    try {
      return await client(watchOwner, this.options(agent, 15_000)).list({});
    } catch (error) {
      throw new Refusal(`${agent} is not reachable right now.`, { cause: error });
    }
  }

  // How many asks the agent's PR watches have waiting (contracts' `watchOwner.needs`, counts only), kept like its card:
  // a count younger than SUMMARY_FRESH as is, an older one at once while a new one is fetched; an agent that doesn't
  // answer within ASKS_TIMEOUT keeps its last count (0 at first).
  async watchAsks(agent: string): Promise<number> {
    const kept = this.asks.get(agent);
    const age = kept ? performance.now() - kept.asked : Infinity;
    if (kept && age < SUMMARY_FRESH) return kept.n;
    const counted = this.countAsks(agent);
    return kept && age < SUMMARY_KEEP ? kept.n : counted;
  }

  private countAsks(agent: string): Promise<number> {
    const running = this.counting.get(agent);
    if (running) return running;
    const asked = performance.now();
    const made = client(watchOwner, this.options(agent, this.asksTimeoutMs))
      .needs({})
      .then(
        (r) => r.asks,
        () => this.asks.get(agent)?.n ?? 0,
      )
      .then((n) => {
        if (asked >= (this.asksDropped.get(agent) ?? -Infinity)) this.asks.set(agent, { asked, n });
        return n;
      })
      .finally(() => {
        this.counting.delete(agent);
      });
    this.counting.set(agent, made);
    return made;
  }

  // Starts a watch or acts on one; a refusal carries the agent's why. Its kept asks count is dropped.
  async watch(
    agent: string,
    input: { start: Input<typeof watchOwner.start> } | { act: Input<typeof watchOwner.act> },
  ): Promise<string> {
    const api = client(watchOwner, this.options(agent, 30_000));
    try {
      if ('act' in input) return (await api.act(input.act)).message;
      const r = await api.start(input.start);
      return r.again
        ? `Already watching ${r.repo}#${r.number}.`
        : `Watching ${r.repo}#${r.number} to production, then ${r.hours} h of checks.`;
    } catch (error) {
      if (error instanceof CallError && error.status !== 0 && error.status !== 502) {
        throw new Refusal(error.message || 'That did not work.', { cause: error });
      }
      throw new Refusal(`${agent} is not reachable right now.`, { cause: error });
    } finally {
      this.asks.delete(agent);
      this.asksDropped.set(agent, performance.now());
    }
  }

  // How busy the agent's chats are, with the ids the T3 app's links need (contracts' `runtime.activity`).
  t3Activity(agent: string): Promise<Activity> {
    return client(runtime, this.options(agent, 10_000)).activity({});
  }

  // What a phone-ping poll reads of the agent's T3 (contracts' `runtime.watch`); short, as the poll waits on it.
  t3Watch(agent: string, ask: WatchAsk): Promise<Watched> {
    return client(runtime, this.options(agent, 3_000)).watch(ask);
  }

  // A browser's sign-in to the agent's T3 web app: T3's Set-Cookie, [] when it is signed in already or can't be asked.
  async t3Session(agent: string, browser: Input<typeof accounts.browserSession>): Promise<string[]> {
    try {
      return (await client(accounts, this.options(agent, 10_000)).browserSession(browser)).cookies;
    } catch {
      return [];
    }
  }

  forget(agent: string): void {
    this.kept.delete(agent);
    this.forgotten.set(agent, performance.now());
  }
}
