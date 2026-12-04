// What Docket asks of Linear, through @linear/sdk's GraphQL client (one query per need, every field at once). Tests
// put an in-memory Linear behind the same interface.
import {
  AuthenticationLinearError,
  ForbiddenLinearError,
  InternalLinearError,
  LinearClient,
  LinearError,
  NetworkLinearError,
  RatelimitedLinearError,
} from '@linear/sdk';

export interface LinearTeam {
  id: string;
  key: string;
  name: string;
  issues?: number; // its open and closed issues, archived ones aside
}

export interface LinearStateRow {
  id: string;
  name: string;
  type: string; // backlog | unstarted | started | completed | canceled | triage
  color: string;
  position: number;
}

export interface LinearCommentRow {
  id: string;
  body: string;
  createdAt: string;
  userName: string;
  userEmail: string;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  url: string;
  title: string;
  description: string;
  priority: number;
  estimate: number | null;
  dueDate: string | null;
  updatedAt: string;
  archived: boolean;
  stateId: string;
  stateType: string;
  labels: string[];
  comments: LinearCommentRow[];
}

export interface IssueInput {
  title: string;
  description: string;
  priority: number;
  estimate: number | null;
  dueDate: string | null;
  stateId: string;
  labelIds: string[];
}

export interface LinearApi {
  teams(): Promise<LinearTeam[]>;
  states(team: string): Promise<{ states: LinearStateRow[]; labels: { id: string; name: string }[] }>;
  issuesSince(team: string, label: string, since: string): Promise<LinearIssue[]>;
  createIssue(team: string, input: IssueInput): Promise<LinearIssue>;
  updateIssue(id: string, input: IssueInput): Promise<LinearIssue>;
  createComment(issue: string, body: string): Promise<string>;
  updateComment(id: string, body: string): Promise<void>;
  deleteComment(id: string): Promise<void>;
}

const ISSUE = `id identifier url title description priority estimate dueDate updatedAt archivedAt
  state { id type } labels(first: 50) { nodes { name } }
  comments(first: 100) { nodes { id body createdAt user { name email } } }`;

interface RawIssue {
  id: string;
  identifier: string;
  url: string;
  title: string;
  description: string | null;
  priority: number;
  estimate: number | null;
  dueDate: string | null;
  updatedAt: string;
  archivedAt: string | null;
  state: { id: string; type: string };
  labels: { nodes: { name: string }[] };
  comments: { nodes: { id: string; body: string; createdAt: string; user: { name: string; email: string } | null }[] };
}

function issueOf(raw: RawIssue): LinearIssue {
  return {
    id: raw.id,
    identifier: raw.identifier,
    url: raw.url,
    title: raw.title,
    description: raw.description ?? '',
    priority: raw.priority,
    estimate: raw.estimate,
    dueDate: raw.dueDate,
    updatedAt: raw.updatedAt,
    archived: raw.archivedAt !== null,
    stateId: raw.state.id,
    stateType: raw.state.type,
    labels: raw.labels.nodes.map((l) => l.name),
    comments: raw.comments.nodes.map((c) => ({
      id: c.id,
      body: c.body,
      createdAt: c.createdAt,
      userName: c.user?.name ?? 'Linear',
      userEmail: c.user?.email.toLowerCase() ?? '',
    })),
  };
}

// What went wrong with Linear, in words a person can act on; never the request, so never the key.
export function linearTrouble(error: unknown): string {
  if (error instanceof AuthenticationLinearError || error instanceof ForbiddenLinearError)
    return 'Linear did not accept that key. Copy a personal API key from Linear’s settings again, all of it.';
  if (error instanceof RatelimitedLinearError) return 'Linear is limiting requests right now. Try again in a minute.';
  if (error instanceof NetworkLinearError || error instanceof InternalLinearError || !(error instanceof LinearError))
    return 'Linear is not answering right now. Try again in a few minutes.';
  return `Linear refused: ${error.message.slice(0, 200)}`;
}

export function sdkLinear(apiKey: string): LinearApi {
  const gql = new LinearClient({ apiKey }).client;
  async function ask<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await gql.rawRequest<T, Record<string, unknown>>(query, variables);
    if (!res.data) throw new Error('Linear answered without data');
    return res.data;
  }
  return {
    teams: async () =>
      (
        await ask<{ teams: { nodes: (LinearTeam & { issueCount: number })[] } }>(
          'query { teams(first: 100) { nodes { id key name issueCount } } }',
        )
      ).teams.nodes.map(({ issueCount, ...t }) => ({ ...t, issues: issueCount })),
    states: async (team) => {
      const data = await ask<{
        team: { states: { nodes: LinearStateRow[] }; labels: { nodes: { id: string; name: string }[] } };
      }>(
        'query($team: String!) { team(id: $team) { states(first: 100) { nodes { id name type color position } } labels(first: 250) { nodes { id name } } } }',
        { team },
      );
      return { states: data.team.states.nodes, labels: data.team.labels.nodes };
    },
    issuesSince: async (team, label, since) => {
      const out: LinearIssue[] = [];
      let after: string | null = null;
      const filter = {
        team: { id: { eq: team } },
        updatedAt: { gt: since },
        ...(label ? { labels: { name: { eqIgnoreCase: label } } } : {}),
      };
      for (let page = 0; page < 100; page++) {
        const data: { issues: { nodes: RawIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } =
          await ask(
            `query($filter: IssueFilter, $after: String) { issues(filter: $filter, first: 50, after: $after, orderBy: updatedAt, includeArchived: true) { nodes { ${ISSUE} } pageInfo { hasNextPage endCursor } } }`,
            { filter, after },
          );
        out.push(...data.issues.nodes.map(issueOf));
        if (!data.issues.pageInfo.hasNextPage) break;
        after = data.issues.pageInfo.endCursor;
      }
      return out;
    },
    createIssue: async (team, input) => {
      const data = await ask<{ issueCreate: { issue: RawIssue } }>(
        `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { ${ISSUE} } } }`,
        { input: { teamId: team, ...input } },
      );
      return issueOf(data.issueCreate.issue);
    },
    updateIssue: async (id, input) => {
      const data = await ask<{ issueUpdate: { issue: RawIssue } }>(
        `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { issue { ${ISSUE} } } }`,
        { id, input },
      );
      return issueOf(data.issueUpdate.issue);
    },
    createComment: async (issue, body) => {
      const data = await ask<{ commentCreate: { comment: { id: string } } }>(
        'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { comment { id } } }',
        { input: { issueId: issue, body } },
      );
      return data.commentCreate.comment.id;
    },
    updateComment: async (id, body) => {
      await ask(
        'mutation($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }',
        {
          id,
          input: { body },
        },
      );
    },
    deleteComment: async (id) => {
      await ask('mutation($id: String!) { commentDelete(id: $id) { success } }', { id });
    },
  };
}
