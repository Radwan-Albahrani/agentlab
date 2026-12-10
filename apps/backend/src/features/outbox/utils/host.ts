// What the outbox acts through (the owner's approvals and replies, the posts and polls) and the process that runs it (its
// settings, folders and database): the companion registers them when it starts (wire), so loading this feature in
// another service never opens the companion's files or database. Each one is a handle that reads the registered module
// when it is used, so a module's spy or reload is seen at once.
import { lazy, registry } from '@/core/utils/lazy.ts';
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

const host = registry<Host>('the outbox is not started: the companion registers what it acts through at start');
export const useHost = host.register;
const use = host.use;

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
