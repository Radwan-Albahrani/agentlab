// What the tasks need of the code that calls them (the cases, posts and outbox, and what waits for the owner) and of the
// process that runs them (its settings, folders and database): the companion registers them when it starts (wire), so
// loading this feature in another service (the hub reads the tasks' tables) never opens the companion's files or database.
// Each one is a handle that reads the registered module when it is used, so a module's spy or reload is seen at once.
import type * as Config from '../../../entry/companion/config.ts';
import type * as Drafts from '../../../companion/drafts.ts';
import type * as Errands from '../../../companion/errands.ts';
import type * as Inbox from '../../../companion/inbox.ts';
import type { cases as Cases } from '../../cases/index.ts';
import type { gate as Gate, notices as Notices } from '../../outbox/index.ts';
import type { polls as Polls, posts as Posts } from '../../posts/index.ts';

export interface Host {
  readonly config: typeof Config;
  readonly cases: typeof Cases;
  readonly drafts: typeof Drafts;
  readonly errands: typeof Errands;
  readonly gate: typeof Gate;
  readonly inbox: typeof Inbox;
  readonly notices: typeof Notices;
  readonly polls: typeof Polls;
  readonly posts: typeof Posts;
}

let registered: Host | undefined;

export function useHost(host: Host): void {
  registered = host;
}

function use(): Host {
  if (!registered) throw new Error('the tasks are not started: the companion registers what they need at start');
  return registered;
}

function lazy<T extends object>(get: () => T): T {
  return new Proxy({} as T, {
    get: (_, name) => {
      const target = get();
      const value = Reflect.get(target, name) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    has: (_, name) => Reflect.has(get(), name),
  });
}

// The companion's config: its constants by `config.NAME`, the rest by the names it has there.
export const config = lazy(() => use().config);
export const COMP = lazy(() => use().config.COMP);
export const log = lazy(() => use().config.log);
export const hasAccess: typeof Config.hasAccess = (user) => use().config.hasAccess(user);
export const autoRetry: typeof Config.autoRetry = () => use().config.autoRetry();
export const isOwner: typeof Config.isOwner = (uid) => use().config.isOwner(uid);
export const org: typeof Config.org = () => use().config.org();
export const owner: typeof Config.owner = () => use().config.owner();
export const slackForGithub: typeof Config.slackForGithub = (login) => use().config.slackForGithub(login);
export const workTools: typeof Config.workTools = () => use().config.workTools();
export const cases = lazy(() => use().cases);
export const drafts = lazy(() => use().drafts);
export const errands = lazy(() => use().errands);
export const gate = lazy(() => use().gate);
export const inbox = lazy(() => use().inbox);
export const notices = lazy(() => use().notices);
export const polls = lazy(() => use().polls);
export const posts = lazy(() => use().posts);
