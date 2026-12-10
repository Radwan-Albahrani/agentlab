// The host API (contracts' `host`, a unix socket only the hub's group opens): what the watcher sees (containers, usage,
// events), and the host's work the admin starts (restarts, logs, Manage jobs, conversions, cleanups). Screens read a
// snapshot kept for a moment, so one page (or one look for changes) asks the host once.
import { client, CallError, type Client, type ClientOptions } from '@agentlab/core';
import {
  host,
  type Containers,
  type DepsRun,
  type Event,
  type HeldUpdate,
  type Manage,
  type Usage,
} from '@agentlab/core/host';
import { jobs, type JobView } from '@agentlab/core/jobs';
import { Refusal } from './answer.ts';

export const SNAPSHOT_MS = 1500;
export const NO_WATCHER = 'This machine’s watcher (agentlab-watch) is not running, so nothing can change right now.';
export const NO_HOST = 'This machine is not answering right now.';

type HostCalls = typeof host & typeof jobs;

export interface Snapshot {
  up: boolean; // the host answered
  usage: Usage | null;
  containers: Containers;
  events: Event[];
  jobs: JobView[];
  held: HeldUpdate[]; // updates held back (dependency checks failed, or rolled back after breaking a service)
  depsRun: DepsRun | null; // the dependency job's last run: what it took, and the test failures that were not its
}

const EMPTY_CONTAINERS: Containers = { at: 0, items: [], stacks: [] };
export const ALIVE_WITHIN = 120; // s

export function watcherAlive(s: Snapshot): boolean {
  return s.usage !== null && Date.now() / 1000 - s.usage.at < ALIVE_WITHIN;
}

export class Host {
  readonly api: Client<HostCalls>;
  private kept: [number, Promise<Snapshot>] | undefined;

  constructor(opts: ClientOptions) {
    this.api = client({ ...host, ...jobs }, { timeoutMs: 15_000, ...opts });
  }

  // What the watcher saw, asked once per SNAPSHOT_MS however many screens want it.
  snapshot(): Promise<Snapshot> {
    const at = performance.now();
    if (this.kept && at - this.kept[0] < SNAPSHOT_MS) return this.kept[1];
    const fresh = this.read();
    this.kept = [at, fresh];
    return fresh;
  }

  forget(): void {
    this.kept = undefined;
  }

  private async read(): Promise<Snapshot> {
    const [containers, usage, events, list, held] = await Promise.allSettled([
      this.api.containers({}),
      this.api.usage({}),
      this.api.events({ limit: 1000 }),
      this.api.list({}),
      this.api.held({}),
    ]);
    return {
      up: containers.status === 'fulfilled',
      containers: containers.status === 'fulfilled' ? containers.value : EMPTY_CONTAINERS,
      usage: usage.status === 'fulfilled' ? usage.value : null,
      events: events.status === 'fulfilled' ? events.value.events : [],
      jobs: list.status === 'fulfilled' ? list.value.jobs : [],
      held: held.status === 'fulfilled' ? held.value.held : [],
      depsRun: held.status === 'fulfilled' ? (held.value.run ?? null) : null,
    };
  }

  // The watcher's last look is recent: what the hub asks of the host can happen now.
  async alive(): Promise<boolean> {
    return watcherAlive(await this.snapshot());
  }

  // A change that needs the watcher refuses, in words for the person, while it is not running.
  async needWatcher(): Promise<void> {
    if (!(await this.alive())) throw new Refusal(NO_WATCHER);
  }

  // A Manage job for the host queue, checked here and again there; its job.
  async manage(by: string, job: Manage): Promise<string> {
    return (await this.call(() => this.api.manage({ by, job }))).id;
  }

  async restart(container: string): Promise<string> {
    const out = await this.call(() => this.api.restart({ container }));
    if (!out.ok) throw new Refusal(out.message);
    return out.message;
  }

  // A call whose refusal is the person's to read (a 4xx carries the host's why); a host that doesn't answer says so.
  async call<T>(make: () => Promise<T>): Promise<T> {
    try {
      const out = await make();
      this.forget();
      return out;
    } catch (error) {
      if (error instanceof CallError && error.status >= 400 && error.status < 500) {
        throw new Refusal(error.message, { cause: error });
      }
      throw new Refusal(NO_HOST, { cause: error });
    }
  }
}
