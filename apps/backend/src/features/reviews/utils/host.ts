// What the companion's review code needs of the process that runs it: its settings and secrets, jobs, tasks and state.
// The companion registers them when it starts (`useCompanion`), so loading the feature in another service (the agent's
// Accounts keeps the hand-overs) never opens the companion's files or database. Each is a handle that reads the registered
// module when it is used, so a module's spy or reload is seen at once.
import type { GithubStatus } from '@agentlab/platform/companion';
import type * as Config from '../../../entry/companion/config.ts';
import type * as Jobs from '../../../companion/jobs.ts';
import type * as Later from '../../../companion/later.ts';
import type * as Machine from '../../../companion/machine.ts';
import type * as Notices from '../../../companion/notices.ts';
import type * as Prompts from '../../../companion/prompts.ts';
import type * as Store from '../../../companion/state.ts';
import type * as Tasks from '../../../companion/tasks.ts';
import type { GitHub } from '../../github/index.ts';

export interface Companion {
  readonly config: typeof Config;
  readonly jobs: typeof Jobs;
  readonly later: typeof Later;
  readonly machine: typeof Machine;
  readonly notices: typeof Notices;
  readonly prompts: typeof Prompts;
  readonly store: typeof Store;
  readonly tasks: typeof Tasks;
  readonly github: {
    app(): GitHub | null; // the GitHub App's client, null while its secrets are not set
    readonly status: GithubStatus;
  };
}

let registered: Companion | undefined;

export function useCompanion(companion: Companion): void {
  registered = companion;
}

function use(): Companion {
  if (!registered) throw new Error('the reviews are not started: the companion registers itself with them at start');
  return registered;
}

function lazy<T extends object>(get: () => T): T {
  return new Proxy({} as T, {
    get: (_, name) => {
      const target = get();
      const value = Reflect.get(target, name) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    set: (_, name, value) => Reflect.set(get(), name, value),
    has: (_, name) => Reflect.has(get(), name),
    deleteProperty: (_, name) => Reflect.deleteProperty(get(), name),
  });
}

export const config = lazy(() => use().config);
export const jobs = lazy(() => use().jobs);
export const later = (...args: Parameters<typeof Later.later>): void => {
  use().later.later(...args);
};
export const machine = lazy(() => use().machine);
export const notices = lazy(() => use().notices);
export const prompts = lazy(() => use().prompts);
export const tasks = lazy(() => use().tasks);
export const github = lazy(() => use().github);

// the companion's memory: its tasks and the reviews' batches, and its one write of them
export const state = lazy(() => use().store.state);
export const save = (): void => {
  use().store.save();
};
export const key = (...args: Parameters<typeof Store.key>): ReturnType<typeof Store.key> => use().store.key(...args);
export const keyOf = (...args: Parameters<typeof Store.keyOf>): ReturnType<typeof Store.keyOf> =>
  use().store.keyOf(...args);
export const reviewOf = (...args: Parameters<typeof Store.reviewOf>): ReturnType<typeof Store.reviewOf> =>
  use().store.reviewOf(...args);
export const newTask = (...args: Parameters<typeof Store.newTask>): ReturnType<typeof Store.newTask> =>
  use().store.newTask(...args);
export const taskChat = (...args: Parameters<typeof Store.taskChat>): ReturnType<typeof Store.taskChat> =>
  use().store.taskChat(...args);

export const COMP = lazy(() => use().config.COMP);
export const log = lazy(() => use().config.log);
