// What the outbox acts through (the owner's approvals and replies, the posts and polls): the companion registers them when
// it starts (wire), so loading this feature in another service never opens the companion's files or database. The
// companion's own settings, folders and database come from the core's companion config. Each one is a handle that reads
// the registered module when it is used, so a module's spy or reload is seen at once.
import { lazy, registry } from '@/core/utils/lazy.ts';
import type { HandedName } from '@/features/channels/index.ts';
import type { Task } from '@/features/tasks/index.ts';
import type {
  cases as Cases,
  errands as Errands,
  vacationDigest as VacationDigest,
  vacationReply as VacationReply,
  vacationTeam as VacationTeam,
} from '../../cases/index.ts';
import type { grants as Grants, polls as Polls, posts as Posts } from '../../posts/index.ts';

export { COMP, config, hasAccess, isOwner, log, owner } from '@/core/companion-config.ts';

export interface Host {
  readonly cases: typeof Cases;
  readonly commands: { handedCommand(task: Task, name: HandedName, rest: string): Promise<string> };
  readonly errands: typeof Errands;
  readonly grants: typeof Grants;
  readonly polls: typeof Polls;
  readonly posts: typeof Posts;
  readonly vacationDigest: typeof VacationDigest;
  readonly vacationReply: typeof VacationReply;
  readonly vacationTeam: typeof VacationTeam;
}

const host = registry<Host>('the outbox is not started: the companion registers what it acts through at start');
export const useHost = host.register;
const use = host.use;

export const cases = lazy(() => use().cases);
export const commands = lazy(() => use().commands);
export const errands = lazy(() => use().errands);
export const grants = lazy(() => use().grants);
export const polls = lazy(() => use().polls);
export const posts = lazy(() => use().posts);
export const vacationDigest = lazy(() => use().vacationDigest);
export const vacationReply = lazy(() => use().vacationReply);
export const vacationTeam = lazy(() => use().vacationTeam);
