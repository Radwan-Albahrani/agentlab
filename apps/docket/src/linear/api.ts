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
import { prRef } from '@agentlab/platform/utils/github-ref';
import type { Cycle, LinearPerson, LinearRef, LinkPr } from '../db/schema.ts';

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

const REF = 'id identifier title url state { name type }';
const PERSON = 'id name email avatarUrl';
const ISSUE = `id identifier url title description priority estimate dueDate updatedAt archivedAt
  state { id name type } labels(first: 50) { nodes { name } }
  assignee { ${PERSON} } parent { ${REF} } cycle { id number name startsAt endsAt }
  project { id name } projectMilestone { id name }
  attachments(first: 25) { nodes { id url title sourceType metadata } }
  relations(first: 25) { nodes { id type relatedIssue { ${REF} } } }
  inverseRelations(first: 25) { nodes { id type issue { ${REF} } } }
  subscribers(first: 25) { nodes { email } }
  comments(first: 100) { nodes { id body createdAt parent { id } user { name email } reactions { emoji user { name email } }
    resolvedAt resolvingUser { name email } } }
  history(first: 50) { nodes { id createdAt actor { id name email } botActor { name } fromState { name }
    toState { name } fromAssignee { name }
    toAssignee { name } addedLabels { name } removedLabels { name } relationChanges { identifier type }
    attachment { title url } fromTitle toTitle fromPriority toPriority fromEstimate toEstimate fromDueDate toDueDate
    fromCycle { number } toCycle { number } fromProject { name } toProject { name } fromParent { identifier }
    toParent { identifier } } }`;

interface RawRef {
  id: string;
  identifier: string;
  title: string;
  url: string;
  state: { name: string; type: string } | null;
}
interface RawPerson {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
}
interface Named {
  name: string;
}
interface RawHistory {
  id: string;
  createdAt: string;
  actor: { id: string; name: string; email: string } | null;
  botActor: Named | null; // an integration (GitHub, Slack) or automation acting, even when `actor` names a person
  fromState: Named | null;
  toState: Named | null;
  fromAssignee: Named | null;
  toAssignee: Named | null;
  addedLabels: Named[] | null;
  removedLabels: Named[] | null;
  relationChanges: { identifier: string; type: string }[] | null;
  attachment: { title: string; url: string } | null;
  fromTitle: string | null;
  toTitle: string | null;
  fromPriority: number | null;
  toPriority: number | null;
  fromEstimate: number | null;
  toEstimate: number | null;
  fromDueDate: string | null;
  toDueDate: string | null;
  fromCycle: { number: number } | null;
  toCycle: { number: number } | null;
  fromProject: Named | null;
  toProject: Named | null;
  fromParent: { identifier: string } | null;
  toParent: { identifier: string } | null;
}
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
  state: { id: string; name: string; type: string };
  labels: { nodes: Named[] };
  assignee: RawPerson | null;
  parent: RawRef | null;
  cycle: { id: string; number: number; name: string | null; startsAt: string; endsAt: string } | null;
  project: { id: string; name: string } | null;
  projectMilestone: { id: string; name: string } | null;
  attachments: { nodes: { id: string; url: string; title: string; sourceType: string | null; metadata: unknown }[] };
  relations: { nodes: { id: string; type: string; relatedIssue: RawRef }[] };
  inverseRelations: { nodes: { id: string; type: string; issue: RawRef }[] };
  subscribers: { nodes: { email: string }[] };
  comments: {
    nodes: {
      id: string;
      body: string;
      createdAt: string;
      parent: { id: string } | null;
      user: { name: string; email: string } | null;
      reactions: { emoji: string; user: { name: string; email: string } | null }[] | null;
      resolvedAt: string | null;
      resolvingUser: { name: string; email: string } | null;
    }[];
  };
  history: { nodes: RawHistory[] };
}

export function personOf(raw: RawPerson): LinearPerson {
  return { id: raw.id, name: raw.name, email: raw.email.toLowerCase(), avatar: raw.avatarUrl ?? '' };
}

function refOf(raw: RawRef): LinearRef {
  return {
    id: raw.id,
    identifier: raw.identifier,
    title: raw.title,
    url: raw.url,
    state: raw.state?.name ?? '',
    type: raw.state?.type ?? '',
  };
}

// A GitHub pull request's link: its repository and number.
const githubPr = (url: string) => (url.startsWith('https://github.com/') ? prRef(url) : undefined);

// A GitHub pull request among the attachments: by its URL, its state from Linear's GitHub metadata when it has it.
export function prOf(url: string, metadata: unknown = null): LinkPr | null {
  const pr = githubPr(url);
  if (!pr) return null;
  const meta = (metadata ?? {}) as { status?: unknown; draft?: unknown };
  const state = meta.draft === true ? 'draft' : typeof meta.status === 'string' ? meta.status : '';
  return { ...pr, state };
}

const RELATION_WORDS: Record<string, string> = { b: 'blocks', d: 'duplicate', r: 'related', s: 'related', x: 'blocks' };

function* historyOf(h: RawHistory): Generator<Omit<LinearHistoryRow, 'id' | 'at' | 'by'>> {
  const name = (n: Named | null) => n?.name ?? '';
  const text = (v: string | number | null) => (v === null ? '' : String(v));
  if (h.fromState || h.toState) yield { kind: 'moved', from: name(h.fromState), to: name(h.toState), detail: '' };
  if (h.fromAssignee || h.toAssignee) {
    yield { kind: 'edited', from: name(h.fromAssignee), to: name(h.toAssignee), detail: 'assignee' };
  }
  if (h.addedLabels?.length || h.removedLabels?.length) {
    const removed = (h.removedLabels ?? []).map((l) => l.name).join(', ');
    const added = (h.addedLabels ?? []).map((l) => l.name).join(', ');
    yield { kind: 'edited', from: removed, to: added, detail: 'labels' };
  }
  for (const r of h.relationChanges ?? []) {
    const kind = r.type.startsWith('r') ? 'unrelated' : 'related';
    yield { kind, from: RELATION_WORDS[r.type.slice(1, 2)] ?? 'related', to: r.identifier, detail: '' };
  }
  if (h.attachment) yield { kind: 'linked', from: '', to: h.attachment.title, detail: h.attachment.url };
  const pairs: [string, string | number | null, string | number | null][] = [
    ['title', h.fromTitle, h.toTitle],
    ['priority', h.fromPriority, h.toPriority],
    ['estimate', h.fromEstimate, h.toEstimate],
    ['due', h.fromDueDate, h.toDueDate],
    ['cycle', h.fromCycle?.number ?? null, h.toCycle?.number ?? null],
    ['project', name(h.fromProject) || null, name(h.toProject) || null],
    ['parent', h.fromParent?.identifier ?? null, h.toParent?.identifier ?? null],
  ];
  for (const [detail, from, to] of pairs) {
    if (from !== null || to !== null) yield { kind: 'edited', from: text(from), to: text(to), detail };
  }
}

function issueOf(raw: RawIssue): LinearIssue {
  const self: LinearRef = {
    id: raw.id,
    identifier: raw.identifier,
    title: raw.title,
    url: raw.url,
    state: raw.state.name,
    type: raw.state.type,
  };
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
    stateName: raw.state.name,
    labels: raw.labels.nodes.map((l) => l.name),
    comments: raw.comments.nodes.map((c) => ({
      id: c.id,
      body: c.body,
      createdAt: c.createdAt,
      parentId: c.parent?.id ?? '',
      userName: c.user?.name ?? 'Linear',
      userEmail: c.user?.email.toLowerCase() ?? '',
      reactions: (c.reactions ?? []).map((r) => ({
        emoji: r.emoji,
        name: r.user?.name ?? 'Linear',
        email: r.user?.email.toLowerCase() ?? '',
      })),
      resolvedAt: c.resolvedAt ?? '',
      resolvedByName: c.resolvingUser?.name ?? '',
      resolvedByEmail: c.resolvingUser?.email.toLowerCase() ?? '',
    })),
    assignee: raw.assignee ? personOf(raw.assignee) : null,
    parent: raw.parent ? refOf(raw.parent) : null,
    cycle: raw.cycle
      ? {
          id: raw.cycle.id,
          number: raw.cycle.number,
          name: raw.cycle.name ?? `Cycle ${raw.cycle.number}`,
          starts: raw.cycle.startsAt,
          ends: raw.cycle.endsAt,
        }
      : null,
    project: raw.project,
    milestone: raw.projectMilestone,
    attachments: raw.attachments.nodes.map((a) => ({
      id: a.id,
      url: a.url,
      title: a.title,
      pr: a.sourceType === 'github' || githubPr(a.url) ? prOf(a.url, a.metadata) : null,
    })),
    relations: [
      ...raw.relations.nodes.map((r) => ({ id: r.id, type: r.type, from: self, to: refOf(r.relatedIssue) })),
      ...raw.inverseRelations.nodes.map((r) => ({ id: r.id, type: r.type, from: refOf(r.issue), to: self })),
    ],
    subscribers: raw.subscribers.nodes.map((s) => s.email.toLowerCase()),
    history: raw.history.nodes.flatMap((h) =>
      [...historyOf(h)].map((row, n) => ({ ...row, id: `${h.id}#${n}`, at: h.createdAt, by: h.actor?.name ?? '' })),
    ),
    stateChange: stateChangeOf(raw.history.nodes, raw.state.name),
  };
}

// The latest entry that set the state it has now; none when the history Linear sent does not reach it.
function stateChangeOf(nodes: RawHistory[], state: string): LinearStateChange | null {
  const last = nodes
    .filter((h) => h.toState)
    .reduce<RawHistory | null>((a, h) => (!a || Date.parse(h.createdAt) > Date.parse(a.createdAt) ? h : a), null);
  if (last?.toState?.name !== state) return null;
  const person = last.actor && !last.botActor ? { id: last.actor.id, email: last.actor.email.toLowerCase() } : null;
  return { at: last.createdAt, person };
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

const PAGE = 50;
const MAX_PAGES = 100;

export function sdkLinear(apiKey: string): LinearApi {
  const gql = new LinearClient({ apiKey }).client;
  async function ask<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await gql.rawRequest<T, Record<string, unknown>>(query, variables);
    if (!res.data) throw new Error('Linear answered without data');
    return res.data;
  }
  async function issues(filter: Record<string, unknown>): Promise<LinearIssue[]> {
    const out: LinearIssue[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data: { issues: { nodes: RawIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } =
        await ask(
          `query($filter: IssueFilter, $after: String) { issues(filter: $filter, first: ${PAGE}, after: $after, orderBy: updatedAt, includeArchived: true) { nodes { ${ISSUE} } pageInfo { hasNextPage endCursor } } }`,
          { filter, after },
        );
      out.push(...data.issues.nodes.map(issueOf));
      if (!data.issues.pageInfo.hasNextPage) break;
      after = data.issues.pageInfo.endCursor;
    }
    return out;
  }
  return {
    teams: async () =>
      (
        await ask<{ teams: { nodes: (LinearTeam & { issueCount: number })[] } }>(
          'query { teams(first: 100) { nodes { id key name issueCount } } }',
        )
      ).teams.nodes.map(({ issueCount, ...t }) => ({ ...t, issues: issueCount })),
    viewer: async () => personOf((await ask<{ viewer: RawPerson }>(`query { viewer { ${PERSON} } }`)).viewer),
    users: async () =>
      (
        await ask<{ users: { nodes: RawPerson[] } }>(`query { users(first: 250) { nodes { ${PERSON} } } }`)
      ).users.nodes.map(personOf),
    states: async (team) => {
      const data = await ask<{
        team: { states: { nodes: LinearStateRow[] }; labels: { nodes: { id: string; name: string }[] } };
      }>(
        'query($team: String!) { team(id: $team) { states(first: 100) { nodes { id name type color position } } labels(first: 250) { nodes { id name } } } }',
        { team },
      );
      return { states: data.team.states.nodes, labels: data.team.labels.nodes };
    },
    issuesSince: (team, label, since) =>
      issues({
        team: { id: { eq: team } },
        updatedAt: { gt: since },
        ...(label ? { labels: { name: { eqIgnoreCase: label } } } : {}),
      }),
    issuesByIds: async (ids) => {
      const out: LinearIssue[] = [];
      for (let n = 0; n < ids.length; n += PAGE) out.push(...(await issues({ id: { in: ids.slice(n, n + PAGE) } })));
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
    createComment: async (issue, body, parent) => {
      const data = await ask<{ commentCreate: { comment: { id: string } } }>(
        'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { comment { id } } }',
        { input: { issueId: issue, body, ...(parent ? { parentId: parent } : {}) } },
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
    resolveComment: async (id) => {
      await ask('mutation($id: String!) { commentResolve(id: $id) { success } }', { id });
    },
    unresolveComment: async (id) => {
      await ask('mutation($id: String!) { commentUnresolve(id: $id) { success } }', { id });
    },
    createRelation: async (from, to, type) => {
      const data = await ask<{ issueRelationCreate: { issueRelation: { id: string } } }>(
        'mutation($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { issueRelation { id } } }',
        { input: { issueId: from, relatedIssueId: to, type } },
      );
      return data.issueRelationCreate.issueRelation.id;
    },
    deleteRelation: async (id) => {
      await ask('mutation($id: String!) { issueRelationDelete(id: $id) { success } }', { id });
    },
    createLink: async (issue, url, title) => {
      const data = await ask<{ attachmentLinkURL: { attachment: { id: string } } }>(
        'mutation($issue: String!, $url: String!, $title: String) { attachmentLinkURL(issueId: $issue, url: $url, title: $title) { attachment { id } } }',
        { issue, url, title: title || null },
      );
      return data.attachmentLinkURL.attachment.id;
    },
    deleteLink: async (id) => {
      await ask('mutation($id: String!) { attachmentDelete(id: $id) { success } }', { id });
    },
    fileUpload: async (contentType, filename, size) => {
      const data = await ask<{ fileUpload: { uploadFile: LinearUploadTarget | null } }>(
        'mutation($contentType: String!, $filename: String!, $size: Int!) { fileUpload(contentType: $contentType, filename: $filename, size: $size) { uploadFile { uploadUrl assetUrl headers { key value } } } }',
        { contentType, filename, size },
      );
      if (!data.fileUpload.uploadFile) throw new Error('Linear gave no upload address');
      return data.fileUpload.uploadFile;
    },
  };
}
