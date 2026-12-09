// The shapes an issue is read and written in.
import type { Actor } from '@agentlab/core/docket-model';
import type { cycles, Cycle, issueLinear, issues, links, milestones, PendingStart } from './schema.ts';
import type { IssueLink } from './utils/linear.ts';

export type IssueColumns = typeof issues.$inferSelect;
export type LinkRow = typeof links.$inferSelect;

export interface Milestone {
  id: string; // Linear's
  name: string;
}

export type IssueRow = Omit<
  IssueColumns,
  | 'project'
  | 'dueMs'
  | 'parent'
  | 'assigneeKind'
  | 'assigneePerson'
  | 'assigneeAgent'
  | 'assigneeCompanion'
  | 'startState'
  | 'startBy'
  | 'startMs'
  | 'startWhy'
  | 'startAbout'
  | 'startAboutWho'
  | 'cycle'
  | 'milestone'
> &
  IssueLink & {
    project: string; // '' : none
    due: string; // YYYY-MM-DD ('' : none)
    parent: string; // '' : none
    assignee: Actor | null;
    start: PendingStart | null;
    labels: string[]; // its labels' names, by name
    cycle: Cycle | null; // Linear's, read-only
    milestone: Milestone | null; // its project's in Linear, read-only
  };
export type IssueValues = Partial<Omit<IssueRow, 'id'>>;

// An issue's columns with the rows it is read together with.
export interface Joined {
  issue: IssueColumns;
  cycle: typeof cycles.$inferSelect | null;
  milestone: typeof milestones.$inferSelect | null;
  link: typeof issueLinear.$inferSelect | null;
}
