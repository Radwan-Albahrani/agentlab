// An in-memory Linear for the sync's tests: a team with Linear's default workflow (and its Duplicate state), people,
// issues with their relations, links, comments and history, and a board connected to it.
import { AuthenticationLinearError, NetworkLinearError } from '@linear/sdk';
import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Docket, type DocketBase } from '#backend/src/entry/docket/base.ts';
import type { LinearPerson } from '#backend/src/features/boards/index.ts';
import { issueLinear, type LinearRef } from '#backend/src/features/issues/index.ts';
import type {
  IssueInput,
  LinearApi,
  LinearIssue,
  LinearRelation,
  LinearStateRow,
  LinearTeam,
  LinearUploadTarget,
} from '#backend/src/features/linear/linear.client.ts';
import { LinearRepository, type LinearStore } from '#backend/src/features/linear/repository.ts';
import type { LinearEnv } from '#backend/src/features/linear/utils/deps.ts';
import { importStates, setKey, setSettings } from '#backend/src/features/linear/utils/settings.ts';
import { SARA, person, teamBoard, world, type World } from './helpers.ts';

export const TEAM: LinearTeam = { id: 'team-1', key: 'LIN', name: 'Linear team' };
export const STATES: LinearStateRow[] = [
  { id: 's-backlog', name: 'Backlog', type: 'backlog', color: '#bec2c8', position: 0 },
  { id: 's-todo', name: 'Todo', type: 'unstarted', color: '#e2e2e2', position: 1 },
  { id: 's-doing', name: 'In Progress', type: 'started', color: '#f2c94c', position: 2 },
  { id: 's-review', name: 'In Review', type: 'started', color: '#0f783c', position: 3 },
  { id: 's-done', name: 'Done', type: 'completed', color: '#5e6ad2', position: 4 },
  { id: 's-canceled', name: 'Canceled', type: 'canceled', color: '#95a2b3', position: 5 },
  { id: 's-duplicate', name: 'Duplicate', type: 'duplicate', color: '#95a2b3', position: 6 },
];
export const ME: LinearPerson = { id: 'u-me', name: 'Sara in Linear', email: 'sara@work.example', avatar: '' };
export const JORDAN: LinearPerson = {
  id: 'u-jordan',
  name: 'Jordan',
  email: 'jordan@work.example',
  avatar: 'https://a/b.png',
};
export const OMAR_L: LinearPerson = { id: 'u-omar', name: 'Omar', email: 'omar@example.com', avatar: '' };

export class FakeLinear implements LinearApi {
  readonly issues = new Map<string, LinearIssue>();
  readonly labels = [
    { id: 'l-bug', name: 'bug' },
    { id: 'l-agent', name: 'agent' },
  ];
  readonly keys: string[] = [];
  readonly people = [ME, JORDAN, OMAR_L];
  readonly calls: string[] = []; // the writes Docket asked of it
  clock = Date.parse('2026-12-01T00:00:00Z');
  private n = 0;

  stamp(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  teamList: LinearTeam[] = [{ ...TEAM, issues: 3 }];
  teams(): Promise<LinearTeam[]> {
    return Promise.resolve(this.teamList);
  }
  viewer(): Promise<LinearPerson> {
    return Promise.resolve(ME);
  }
  users(): Promise<LinearPerson[]> {
    return Promise.resolve(this.people);
  }
  states(): Promise<{ states: LinearStateRow[]; labels: { id: string; name: string }[] }> {
    return Promise.resolve({ states: STATES, labels: this.labels });
  }
  issuesSince(_team: string, label: string, since: string): Promise<LinearIssue[]> {
    return Promise.resolve(
      [...this.issues.values()].filter(
        (i) => i.updatedAt > since && (!label || i.labels.some((l) => l.toLowerCase() === label.toLowerCase())),
      ),
    );
  }
  issuesByIds(ids: string[]): Promise<LinearIssue[]> {
    return Promise.resolve(ids.map((id) => this.issues.get(id)).filter((i): i is LinearIssue => i !== undefined));
  }
  ref(id: string): LinearRef {
    const i = this.issues.get(id);
    const state = STATES.find((s) => s.id === i?.stateId);
    return {
      id,
      identifier: i?.identifier ?? id,
      title: i?.title ?? '',
      url: i?.url ?? '',
      state: state?.name ?? '',
      type: state?.type ?? '',
    };
  }
  add(fields: Partial<LinearIssue> = {}): LinearIssue {
    const n = ++this.n;
    const issue: LinearIssue = {
      id: `lin-${n}`,
      identifier: `LIN-${n}`,
      url: `https://linear.app/x/issue/LIN-${n}`,
      title: `Linear ${n}`,
      description: '',
      priority: 0,
      estimate: null,
      dueDate: null,
      updatedAt: this.stamp(),
      archived: false,
      stateId: 's-todo',
      stateType: 'unstarted',
      stateName: 'Todo',
      labels: ['agent'],
      comments: [],
      assignee: null,
      parent: null,
      cycle: null,
      project: null,
      milestone: null,
      attachments: [],
      relations: [],
      subscribers: [],
      history: [],
      stateChange: null,
      ...fields,
    };
    this.issues.set(issue.id, issue);
    return issue;
  }
  // a relation made in Linear: both its issues list it, as Linear's relations and inverseRelations do
  relate(from: string, to: string, type: string, id = `r-${++this.n}`): string {
    const rel: LinearRelation = { id, type, from: this.ref(from), to: this.ref(to) };
    for (const end of [from, to]) {
      const i = this.issues.get(end);
      if (i) this.issues.set(end, { ...i, relations: [...i.relations, rel], updatedAt: this.stamp() });
    }
    return id;
  }
  private apply(issue: LinearIssue, input: IssueInput): LinearIssue {
    const state = STATES.find((s) => s.id === input.stateId);
    const names = input.labelIds.map((id) => this.labels.find((l) => l.id === id)?.name ?? '');
    const assignee =
      input.assigneeId === undefined ? issue.assignee : (this.people.find((p) => p.id === input.assigneeId) ?? null);
    const at = this.stamp();
    const moved = state !== undefined && state.id !== issue.stateId;
    const next: LinearIssue = {
      ...issue,
      // Docket's push changes it as the key's user, as Linear's history then says
      stateChange: moved ? { at, person: { id: ME.id, email: ME.email } } : issue.stateChange,
      title: input.title,
      description: input.description,
      priority: input.priority,
      estimate: input.estimate,
      dueDate: input.dueDate,
      stateId: state?.id ?? issue.stateId,
      stateType: state?.type ?? issue.stateType,
      stateName: state?.name ?? issue.stateName,
      labels: names,
      assignee,
      updatedAt: at,
    };
    this.issues.set(next.id, next);
    return next;
  }
  createIssue(_team: string, input: IssueInput): Promise<LinearIssue> {
    this.calls.push('createIssue');
    return Promise.resolve(this.apply(this.add(), input));
  }
  updateIssue(id: string, input: IssueInput): Promise<LinearIssue> {
    this.calls.push(`updateIssue ${id}${input.teamId && input.teamId !== TEAM.id ? ` team ${input.teamId}` : ''}`);
    const issue = this.issues.get(id);
    if (!issue) return Promise.reject(new Error('Entity not found'));
    return Promise.resolve(this.apply(issue, input));
  }
  createComment(issue: string, body: string, parent?: string): Promise<string> {
    const found = this.issues.get(issue);
    const id = `c-${++this.n}`;
    if (found) {
      found.comments.push({
        id,
        body,
        createdAt: this.stamp(),
        parentId: parent ?? '',
        userName: 'API',
        userEmail: '',
        reactions: [],
        resolvedAt: '',
        resolvedByName: '',
        resolvedByEmail: '',
      });
    }
    return Promise.resolve(id);
  }
  private commentOf(id: string) {
    return [...this.issues.values()]
      .flatMap((i) => i.comments.map((c) => ({ issue: i, c })))
      .find((x) => x.c.id === id);
  }
  updateComment(id: string, body: string): Promise<void> {
    const found = this.commentOf(id);
    if (!found) return Promise.reject(new Error('Entity not found'));
    found.c.body = body;
    return Promise.resolve();
  }
  deleteComment(id: string): Promise<void> {
    const found = this.commentOf(id);
    if (!found) return Promise.reject(new Error('Entity not found'));
    found.issue.comments = found.issue.comments.filter((c) => c.id !== id);
    return Promise.resolve();
  }
  // as the key's user, the way Linear resolves a thread for whoever asks
  resolveComment(id: string): Promise<void> {
    this.calls.push(`resolveComment ${id}`);
    const found = this.commentOf(id);
    if (!found) return Promise.reject(new Error('Entity not found'));
    Object.assign(found.c, { resolvedAt: this.stamp(), resolvedByName: ME.name, resolvedByEmail: ME.email });
    return Promise.resolve();
  }
  unresolveComment(id: string): Promise<void> {
    this.calls.push(`unresolveComment ${id}`);
    const found = this.commentOf(id);
    if (!found) return Promise.reject(new Error('Entity not found'));
    Object.assign(found.c, { resolvedAt: '', resolvedByName: '', resolvedByEmail: '' });
    return Promise.resolve();
  }
  createRelation(from: string, to: string, type: string): Promise<string> {
    this.calls.push(`createRelation ${from} ${type} ${to}`);
    return Promise.resolve(this.relate(from, to, type));
  }
  deleteRelation(id: string): Promise<void> {
    this.calls.push(`deleteRelation ${id}`);
    for (const [key, i] of this.issues) {
      this.issues.set(key, { ...i, relations: i.relations.filter((r) => r.id !== id) });
    }
    return Promise.resolve();
  }
  createLink(issue: string, url: string, title: string): Promise<string> {
    this.calls.push(`createLink ${issue} ${url}`);
    const id = `a-${++this.n}`;
    const i = this.issues.get(issue);
    if (i) this.issues.set(issue, { ...i, attachments: [...i.attachments, { id, url, title, pr: null }] });
    return Promise.resolve(id);
  }
  deleteLink(id: string): Promise<void> {
    this.calls.push(`deleteLink ${id}`);
    for (const [key, i] of this.issues) {
      this.issues.set(key, { ...i, attachments: i.attachments.filter((a) => a.id !== id) });
    }
    return Promise.resolve();
  }
  fileUpload(contentType: string, filename: string, size: number): Promise<LinearUploadTarget> {
    this.calls.push(`fileUpload ${contentType} ${filename} ${size}`);
    const n = ++this.n;
    return Promise.resolve({
      uploadUrl: `https://storage.example/put/${n}`,
      assetUrl: `https://uploads.linear.app/org/${n}/${filename}`,
      headers: [{ key: 'x-goog-meta', value: 'linear' }],
    });
  }
}

// The Linear feature's rows, over a service's database.
export function storeOf(base: DocketBase): LinearStore {
  return Effect.runSync(
    Effect.service(LinearRepository).pipe(
      Effect.provide(LinearRepository.layer.pipe(Layer.provide(Layer.succeed(Docket, base)))),
    ),
  );
}

export async function setup(key = 'ENG'): Promise<{ w: World; linear: FakeLinear; deps: LinearEnv; board: string }> {
  const w = world();
  w.clock.now = Date.parse('2026-12-02T00:00:00Z');
  const board = await teamBoard(w, key);
  const linear = new FakeLinear();
  const deps: LinearEnv = {
    store: storeOf(w.ctx),
    secrets: mkdtempSync(join(tmpdir(), 'docket-secrets-')),
    api: (apiKey) => {
      linear.keys.push(apiKey);
      if (apiKey === 'lin_api_down') throw new NetworkLinearError({ message: 'fetch failed' }, []);
      if (apiKey !== 'lin_api_good') throw new AuthenticationLinearError({ message: 'Authentication required' }, []);
      return linear;
    },
  };
  return { w, linear, deps, board: board.id };
}

export async function connected(label = 'agent') {
  const s = await setup();
  await setKey(s.w.ctx, s.deps, person(SARA), s.board, 'lin_api_good');
  await setSettings(s.w.ctx, s.deps, person(SARA), s.board, { on: true, team: 'LIN', label, comments: true });
  await importStates(s.w.ctx, s.deps, person(SARA), s.board);
  return s;
}

export function boardOf(w: World, id: string) {
  const board = w.ctx.boards.find(id);
  if (!board) throw new Error('no board');
  return board;
}

export function findLinear(w: World, linearId: string): string {
  return w.ctx.db.select().from(issueLinear).where(eq(issueLinear.linearId, linearId)).get()?.issue ?? '';
}

// Someone changes an issue in Linear.
export function changeInLinear(linear: FakeLinear, id: string, fields: Partial<LinearIssue>): void {
  const issue = linear.issues.get(id);
  if (!issue) throw new Error(`no Linear issue ${id}`);
  linear.issues.set(id, { ...issue, ...fields, updatedAt: linear.stamp() });
}
