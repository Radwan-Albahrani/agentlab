// Where what the owner reads about a conversation goes, decided here for every kind and nowhere else: a test pins each
// row, so a new kind or a changed rule shows up as a changed row.
import type { Kind } from './kinds.ts';

// copy: the owner's case, a copy of the thread and a private thread beside it; private: a thread of the owner's own in
// their DM (opened for a group's conversation, the case's own for an errand); source: the thread the conversation is in
// (a review's pull request thread, a task's own, a quiet chat's once it has opened); dm: one message in the owner's DM,
// no thread; nothing: nothing opens until something has to reach them.
export type Placement = 'copy' | 'private' | 'source' | 'dm' | 'nothing';

export interface PlaceFacts {
  kind: Kind;
  group: boolean; // the conversation is in a group, not in a private chat
  opened: boolean; // the owner already has a thread for it (a case, a team look's head)
  toOwner: boolean; // what is placed is for the owner alone
  byOwner: boolean; // the owner asked for it
}

const ROWS: Readonly<Record<Kind, (f: PlaceFacts) => Placement>> = {
  case: (f) => (f.opened ? 'copy' : f.group ? 'private' : 'source'),
  errand: () => 'private',
  reply: () => 'private',
  team_look: (f) => (f.opened ? 'source' : 'nothing'),
  digest: (f) => (f.opened ? 'source' : 'nothing'),
  review: (f) => (f.byOwner ? (f.group && f.toOwner ? 'private' : 'dm') : f.group && !f.opened ? 'private' : 'source'),
  draft: () => 'private',
  request: () => 'dm',
  notice: () => 'dm',
  task: (f) => (f.group && f.toOwner ? 'private' : 'source'),
};

export function placement(f: PlaceFacts): Placement {
  return ROWS[f.kind](f);
}
