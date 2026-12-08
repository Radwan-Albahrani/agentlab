// Docket's changes feed (@agentlab/platform/changes): which tables people see, and what a change of each is about. The hub
// follows it and tells the pages showing Docket to refetch. Sync stamps are left out, so a Linear pull that changed
// nothing changes nothing here.
import type { Watch } from '@agentlab/platform/changes';

// Topics: 'board' (a board and its settings, statuses, labels, projects, views, members), 'issue' (an issue and
// everything on it), 'run' (a pipeline run), 'inbox' (a person's notices, by their email), 'person', 'agent' (an agent's
// tools and companions). Written by hand, as no row shows them: 'jobs' (by agent) when a call to an agent runs out of
// tries, is retried or dismissed, and 'run' when a queued run turns stuck (stuck.ts).
const byBoard = (table: string): Watch => ({ table, topic: 'board', id: (row) => `${row}."board"` });
const byIssue = (table: string): Watch => ({ table, topic: 'issue', id: (row) => `${row}."issue"` });

export const WATCHES: readonly Watch[] = [
  { table: 'people', topic: 'person', id: (row) => `${row}."email"` },
  // `linear` holds the sync's cursor and last pull besides its settings; `nextNumber` moves with each new issue
  { table: 'boards', topic: 'board', id: (row) => `${row}."id"`, ignore: ['linear', 'nextNumber'] },
  { table: 'board_pipeline', topic: 'board', id: (row) => `${row}."board"` },
  byBoard('statuses'),
  byBoard('labels'),
  byBoard('projects'),
  byBoard('cycles'),
  byBoard('milestones'),
  byBoard('views'),
  byBoard('members'),
  byBoard('invites'),
  byBoard('grants'),
  { table: 'issues', topic: 'issue', id: (row) => `${row}."id"`, ignore: ['linearSeen'] },
  byIssue('issue_labels'),
  byIssue('relations'),
  byIssue('links'),
  byIssue('subscribers'),
  { ...byIssue('comments'), ignore: ['linearPending'] },
  {
    table: 'reactions',
    topic: 'issue',
    id: (row) => `(select "issue" from "comments" where "id" = ${row}."comment")`,
  },
  byIssue('history'),
  byIssue('mention_runs'),
  { table: 'notices', topic: 'inbox', id: (row) => `${row}."person"` },
  { table: 'runs', topic: 'run', id: (row) => `${row}."id"` },
  { table: 'agents', topic: 'agent', id: (row) => `${row}."id"`, ignore: ['linked'] },
  { table: 'companions', topic: 'agent', id: (row) => `${row}."agent"` },
];
