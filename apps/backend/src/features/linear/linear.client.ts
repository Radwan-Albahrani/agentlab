// What Docket asks of Linear, through @linear/sdk's GraphQL client (one query per need, every field at once). Tests
// put an in-memory Linear behind the same interface.
import { LinearClient } from '@linear/sdk';
import { fromHost } from '@/utils/queue.ts';
import type { LinearPerson } from '@/features/boards/index.ts';
import type { Cycle, LinearRef, LinkPr } from '@/features/issues/index.ts';
import { ISSUE, issueOf, PERSON, personOf, type RawIssue, type RawPerson } from './utils/linear-parse.ts';

export interface LinearTeam {
  id: string;
  key: string;
  name: string;
  issues?: number; // its open and closed issues, archived ones aside
}

export interface LinearStateRow {
  id: string;
  name: string;
  type: string; // triage | backlog | unstarted | started | completed | canceled | duplicate
  color: string;
  position: number;
}

export interface LinearCommentRow {
  id: string;
  body: string;
  createdAt: string;
  parentId: string; // '' : it starts a thread
  userName: string;
  userEmail: string;
  reactions: { emoji: string; name: string; email: string }[]; // emoji: Linear's name for it (+1, heart, …)
  resolvedAt: string; // '' : its thread is open (only a thread's first comment is resolved)
  resolvedByName: string; // '' with no email : Linear itself
  resolvedByEmail: string;
}

export interface LinearAttachment {
  id: string;
  url: string;
  title: string;
  pr: LinkPr | null; // a GitHub pull request
}

// A relation as Linear keeps it: `from` blocks, duplicates or relates to `to`; one of them is the issue itself.
export interface LinearRelation {
  id: string;
  type: string; // blocks | duplicate | related | similar
  from: LinearRef;
  to: LinearRef;
}

// An entry of the issue's Linear history, in Docket's words (kind, from, to, detail as Docket's history has them).
export interface LinearHistoryRow {
  id: string;
  at: string;
  by: string; // the actor's name ('' : Linear itself)
  kind: string;
  from: string;
  to: string;
  detail: string;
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
  stateName: string;
  labels: string[];
  comments: LinearCommentRow[];
  assignee: LinearPerson | null;
  parent: LinearRef | null;
  cycle: Cycle | null;
  project: { id: string; name: string } | null;
  milestone: { id: string; name: string } | null;
  attachments: LinearAttachment[];
  relations: LinearRelation[]; // both ways
  subscribers: string[]; // emails, lowercased
  history: LinearHistoryRow[];
  stateChange: LinearStateChange | null; // the last change of its state that Linear's history still lists
}

// When Linear's state last changed and who changed it: a person only when no integration or automation did it.
export interface LinearStateChange {
  at: string;
  person: { id: string; email: string } | null;
}

// What Docket sends of an issue; an assignee, parent or project left out stays as Linear has it.
export interface IssueInput {
  title: string;
  description: string;
  priority: number;
  estimate: number | null;
  dueDate: string | null;
  stateId: string;
  labelIds: string[];
  assigneeId?: string | null;
  parentId?: string | null;
  projectId?: string | null;
  teamId?: string; // an issue moved to a board that syncs another team moves there in Linear too
}

export interface LinearApi {
  teams(): Promise<LinearTeam[]>;
  viewer(): Promise<LinearPerson>;
  users(): Promise<LinearPerson[]>;
  states(team: string): Promise<{ states: LinearStateRow[]; labels: { id: string; name: string }[] }>;
  issuesSince(team: string, label: string, since: string): Promise<LinearIssue[]>;
  issuesByIds(ids: string[]): Promise<LinearIssue[]>;
  createIssue(team: string, input: IssueInput): Promise<LinearIssue>;
  updateIssue(id: string, input: IssueInput): Promise<LinearIssue>;
  createComment(issue: string, body: string, parent?: string): Promise<string>;
  updateComment(id: string, body: string): Promise<void>;
  deleteComment(id: string): Promise<void>;
  resolveComment(id: string): Promise<void>;
  unresolveComment(id: string): Promise<void>;
  createRelation(from: string, to: string, type: string): Promise<string>;
  deleteRelation(id: string): Promise<void>;
  createLink(issue: string, url: string, title: string): Promise<string>;
  deleteLink(id: string): Promise<void>;
  fileUpload(contentType: string, filename: string, size: number): Promise<LinearUploadTarget>;
}

// Where Linear wants a file's bytes PUT (with these headers), and the address it is then served at.
export interface LinearUploadTarget {
  uploadUrl: string;
  assetUrl: string;
  headers: { key: string; value: string }[];
}

const LINEAR_HOST = 'api.linear.app'; // where the sdk sends its requests
const PAGE = 50;
const MAX_PAGES = 100;

interface IssuesPage {
  issues: { nodes: RawIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
}

// The sdk's GraphQL client behind LinearApi, one key's.
export class SdkLinear implements LinearApi {
  private readonly gql: LinearClient['client'];

  constructor(apiKey: string) {
    this.gql = new LinearClient({ apiKey }).client;
  }

  private async ask<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await this.gql.rawRequest<T, Record<string, unknown>>(query, variables).catch((error: unknown) => {
      throw error instanceof Error ? fromHost(error, LINEAR_HOST) : error; // the job's log says where it went
    });
    if (!res.data) throw new Error('Linear answered without data');
    return res.data;
  }

  private async issues(filter: Record<string, unknown>): Promise<LinearIssue[]> {
    const out: LinearIssue[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data: IssuesPage = await this.ask(
        `query($filter: IssueFilter, $after: String) { issues(filter: $filter, first: ${PAGE}, after: $after, orderBy: updatedAt, includeArchived: true) { nodes { ${ISSUE} } pageInfo { hasNextPage endCursor } } }`,
        { filter, after },
      );
      out.push(...data.issues.nodes.map(issueOf));
      if (!data.issues.pageInfo.hasNextPage) break;
      after = data.issues.pageInfo.endCursor;
    }
    return out;
  }

  async teams(): Promise<LinearTeam[]> {
    const data = await this.ask<{ teams: { nodes: (LinearTeam & { issueCount: number })[] } }>(
      'query { teams(first: 100) { nodes { id key name issueCount } } }',
    );
    return data.teams.nodes.map(({ issueCount, ...t }) => ({ ...t, issues: issueCount }));
  }

  async viewer(): Promise<LinearPerson> {
    return personOf((await this.ask<{ viewer: RawPerson }>(`query { viewer { ${PERSON} } }`)).viewer);
  }

  async users(): Promise<LinearPerson[]> {
    const data = await this.ask<{ users: { nodes: RawPerson[] } }>(
      `query { users(first: 250) { nodes { ${PERSON} } } }`,
    );
    return data.users.nodes.map(personOf);
  }

  async states(team: string): Promise<{ states: LinearStateRow[]; labels: { id: string; name: string }[] }> {
    const data = await this.ask<{
      team: { states: { nodes: LinearStateRow[] }; labels: { nodes: { id: string; name: string }[] } };
    }>(
      'query($team: String!) { team(id: $team) { states(first: 100) { nodes { id name type color position } } labels(first: 250) { nodes { id name } } } }',
      { team },
    );
    return { states: data.team.states.nodes, labels: data.team.labels.nodes };
  }

  issuesSince(team: string, label: string, since: string): Promise<LinearIssue[]> {
    return this.issues({
      team: { id: { eq: team } },
      updatedAt: { gt: since },
      ...(label ? { labels: { name: { eqIgnoreCase: label } } } : {}),
    });
  }

  async issuesByIds(ids: string[]): Promise<LinearIssue[]> {
    const out: LinearIssue[] = [];
    for (let n = 0; n < ids.length; n += PAGE) out.push(...(await this.issues({ id: { in: ids.slice(n, n + PAGE) } })));
    return out;
  }

  async createIssue(team: string, input: IssueInput): Promise<LinearIssue> {
    const data = await this.ask<{ issueCreate: { issue: RawIssue } }>(
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { ${ISSUE} } } }`,
      { input: { teamId: team, ...input } },
    );
    return issueOf(data.issueCreate.issue);
  }

  async updateIssue(id: string, input: IssueInput): Promise<LinearIssue> {
    const data = await this.ask<{ issueUpdate: { issue: RawIssue } }>(
      `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { issue { ${ISSUE} } } }`,
      { id, input },
    );
    return issueOf(data.issueUpdate.issue);
  }

  async createComment(issue: string, body: string, parent?: string): Promise<string> {
    const data = await this.ask<{ commentCreate: { comment: { id: string } } }>(
      'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { comment { id } } }',
      { input: { issueId: issue, body, ...(parent ? { parentId: parent } : {}) } },
    );
    return data.commentCreate.comment.id;
  }

  async updateComment(id: string, body: string): Promise<void> {
    await this.ask(
      'mutation($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }',
      { id, input: { body } },
    );
  }

  async deleteComment(id: string): Promise<void> {
    await this.ask('mutation($id: String!) { commentDelete(id: $id) { success } }', { id });
  }

  async resolveComment(id: string): Promise<void> {
    await this.ask('mutation($id: String!) { commentResolve(id: $id) { success } }', { id });
  }

  async unresolveComment(id: string): Promise<void> {
    await this.ask('mutation($id: String!) { commentUnresolve(id: $id) { success } }', { id });
  }

  async createRelation(from: string, to: string, type: string): Promise<string> {
    const data = await this.ask<{ issueRelationCreate: { issueRelation: { id: string } } }>(
      'mutation($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { issueRelation { id } } }',
      { input: { issueId: from, relatedIssueId: to, type } },
    );
    return data.issueRelationCreate.issueRelation.id;
  }

  async deleteRelation(id: string): Promise<void> {
    await this.ask('mutation($id: String!) { issueRelationDelete(id: $id) { success } }', { id });
  }

  async createLink(issue: string, url: string, title: string): Promise<string> {
    const data = await this.ask<{ attachmentLinkURL: { attachment: { id: string } } }>(
      'mutation($issue: String!, $url: String!, $title: String) { attachmentLinkURL(issueId: $issue, url: $url, title: $title) { attachment { id } } }',
      { issue, url, title: title || null },
    );
    return data.attachmentLinkURL.attachment.id;
  }

  async deleteLink(id: string): Promise<void> {
    await this.ask('mutation($id: String!) { attachmentDelete(id: $id) { success } }', { id });
  }

  async fileUpload(contentType: string, filename: string, size: number): Promise<LinearUploadTarget> {
    const data = await this.ask<{ fileUpload: { uploadFile: LinearUploadTarget | null } }>(
      'mutation($contentType: String!, $filename: String!, $size: Int!) { fileUpload(contentType: $contentType, filename: $filename, size: $size) { uploadFile { uploadUrl assetUrl headers { key value } } } }',
      { contentType, filename, size },
    );
    if (!data.fileUpload.uploadFile) throw new Error('Linear gave no upload address');
    return data.fileUpload.uploadFile;
  }
}

export const sdkLinear = (apiKey: string): LinearApi => new SdkLinear(apiKey);
