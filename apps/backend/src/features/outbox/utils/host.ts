// What the outbox acts through (the owner's approvals and replies, the posts and polls) and the process that runs it (its
// settings, folders and database): the companion registers them when it starts (wire), so loading this feature in
// another service never opens the companion's files or database. Each one is a handle that reads the registered module
// when it is used, so a module's spy or reload is seen at once.
import type * as Config from '../../../entry/companion/config.ts';
import type { cases as Cases, errands as Errands } from '../../cases/index.ts';
import type { polls as Polls, posts as Posts } from '../../posts/index.ts';

export interface Host {
  readonly config: typeof Config;
  readonly cases: typeof Cases;
  readonly errands: typeof Errands;
  readonly polls: typeof Polls;
  readonly posts: typeof Posts;
}

let registered: Host | undefined;

export function useHost(host: Host): void {
  registered = host;
}

function use(): Host {
  if (!registered) throw new Error('the outbox is not started: the companion registers what it acts through at start');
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
export const isOwner: typeof Config.isOwner = (uid) => use().config.isOwner(uid);
export const owner: typeof Config.owner = () => use().config.owner();
export const cases = lazy(() => use().cases);
export const errands = lazy(() => use().errands);
export const polls = lazy(() => use().polls);
export const posts = lazy(() => use().posts);
