// The Linear sync's operations as the rest of the service and its jobs call them: a board's connection, its pull and
// re-sync, a push of one issue, the import of a team. Each runs with this service's database and Linear's access.
import type { JobView } from '@agentlab/core/jobs';
import { boardFor, type BoardRow, type PersonWho } from '../../docket/access.ts';
import { DocketError, type Ctx } from '../../entry/docket/ctx.ts';
import type { LinearTeam } from './linear.client.ts';
import { keyOf } from './utils/deps.ts';
import { pull, repair } from './utils/pull.ts';
import { push } from './utils/push.ts';
import { importBoard, importStates, runImport, setKey, setSettings, teamsFor } from './utils/settings.ts';
import { linearBoards, unrepaired } from './utils/store.ts';
import type { LinearDeps } from './utils/deps.ts';

type Progress = (done: number, total: number) => Promise<void>;

export class LinearSyncService {
  private readonly ctx: Ctx;
  private readonly deps: LinearDeps;

  constructor(ctx: Ctx, deps: LinearDeps) {
    this.ctx = ctx;
    this.deps = deps;
  }

  hasKey(board: string): boolean {
    return keyOf(this.deps, board) !== '';
  }

  syncedBoards(): string[] {
    return linearBoards(this.ctx.db);
  }

  unrepairedBoards(): string[] {
    return unrepaired(this.ctx.db);
  }

  setKey(who: PersonWho, ref: string, key: string): Promise<string> {
    return setKey(this.ctx, this.deps, who, ref, key);
  }

  setSettings(
    who: PersonWho,
    ref: string,
    v: { on: boolean; team: string; label: string; comments: boolean },
  ): Promise<string> {
    return setSettings(this.ctx, this.deps, who, ref, v);
  }

  // The board's statuses follow the team's workflow, and every issue is read again so each is in its state.
  async followWorkflow(who: PersonWho, ref: string): Promise<string> {
    const message = await importStates(this.ctx, this.deps, who, ref);
    await this.ctx.jobs.linearRepair(boardFor(this.ctx, who, ref, 'owner').id);
    return message;
  }

  async resync(who: PersonWho, ref: string): Promise<void> {
    const board = boardFor(this.ctx, who, ref, 'owner');
    if (!board.linear.on) throw new DocketError('Turn the Linear sync on first.');
    await this.ctx.jobs.linearRepair(board.id);
  }

  // The import's job as it goes, for the person who started it.
  async importJob(who: PersonWho, id: string): Promise<JobView> {
    const job = await this.ctx.jobs.find(id);
    if (job?.view.name !== 'linear-import' || job.person !== who.email) throw new DocketError('No such import.', 404);
    return job.view;
  }

  teamsFor(key: string): Promise<LinearTeam[]> {
    return teamsFor(this.deps, key);
  }

  importBoard(
    who: PersonWho,
    v: { key: string; team: string; kind: 'private' | 'team'; name: string },
  ): Promise<{ board: BoardRow; job: string }> {
    return importBoard(this.ctx, this.deps, who, v);
  }

  async runImport(board: string, last: boolean, progress: Progress): Promise<void> {
    await runImport(this.ctx, this.deps, board, last, progress);
  }

  async pull(board: string): Promise<void> {
    await pull(this.ctx, this.deps, board);
  }

  push(board: string, issue: string): Promise<void> {
    return push(this.ctx, this.deps, board, issue);
  }

  async repair(board: string, progress: Progress): Promise<void> {
    await repair(this.ctx, this.deps, board, progress);
  }
}
