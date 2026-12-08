// Linear sync's routes (contracts' `docket`): a board's key, settings, statuses, re-sync and the import of a team.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PersonWho } from '../../docket/access.ts';
import { guarded } from '../../docket/utils/http.ts';
import type { LinearSyncService } from './service.ts';

export class LinearSyncController {
  private readonly sync: LinearSyncService;
  private readonly viewer: (req: FastifyRequest) => PersonWho;

  constructor(sync: LinearSyncService, viewer: (req: FastifyRequest) => PersonWho) {
    this.sync = sync;
    this.viewer = viewer;
  }

  register(app: FastifyInstance): void {
    const { sync, viewer } = this;
    serve(app, docket.linearKey, async (i, req) =>
      guarded(async () => ({ message: await sync.setKey(viewer(req), i.board, i.key), issue: null })),
    );
    serve(app, docket.linearSettings, async (i, req) =>
      guarded(async () => ({ message: await sync.setSettings(viewer(req), i.board, i), issue: null })),
    );
    serve(app, docket.linearStates, async (i, req) =>
      guarded(async () => ({ message: await sync.followWorkflow(viewer(req), i.board), issue: null })),
    );
    serve(app, docket.linearResync, async (i, req) =>
      guarded(async () => {
        await sync.resync(viewer(req), i.board);
        return { message: 'Re-syncing every issue with Linear.', issue: null };
      }),
    );
    serve(app, docket.linearTeams, async (i, req) =>
      guarded(async () => {
        viewer(req);
        const teams = await sync.teamsFor(i.key);
        return { teams: teams.map((t) => ({ id: t.id, key: t.key, name: t.name, issues: t.issues ?? 0 })) };
      }),
    );
    serve(app, docket.linearImport, async (i, req) =>
      guarded(async () => {
        const { board, job } = await sync.importBoard(viewer(req), i);
        return { message: `Made ${board.key}; its issues are on their way from Linear.`, board: board.key, job };
      }),
    );
    serve(app, docket.linearImportJob, async (i, req) =>
      guarded(async () => ({ job: await sync.importJob(viewer(req), i.job) })),
    );
  }
}
