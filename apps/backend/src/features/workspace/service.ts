// The agent's workspace: the repositories cloned in it, and the one a Docket run works in (utils/repos.ts says how it is
// picked).
import { Context, Effect, Layer } from 'effect';
import type { WorkspaceRepo } from '@agentlab/core/docket-repo';
import type { Shell } from '../../accounts/utils/shell.ts';
import { pick, realWorkspace, type Clues, type Picked, type Workspace } from './utils/repos.ts';

// Where the workspace is, and the shell that reads its repositories.
export class WorkspaceHost extends Context.Service<WorkspaceHost, { root: string; sh: Shell }>()(
  'agentlab/workspace/WorkspaceHost',
) {}

export class WorkspaceService extends Context.Service<
  WorkspaceService,
  {
    readonly repos: Effect.Effect<WorkspaceRepo[]>;
    readonly files: (folder: string) => Effect.Effect<string[]>;
    readonly about: (folder: string) => Effect.Effect<string>;
    // the folder a run works in when neither the board nor the issue's project names one (undefined: none can be told)
    readonly pick: (ask: (prompt: string) => Promise<string>, clues: Clues) => Effect.Effect<Picked | undefined>;
    // the same workspace for the callers that still run on promises (the runs' and the watches' deps)
    readonly plain: Workspace;
  }
>()('agentlab/workspace/WorkspaceService', {
  make: Effect.gen(function* make() {
    const host = yield* WorkspaceHost;
    const plain = realWorkspace(host.root, host.sh);
    return {
      repos: Effect.promise(() => plain.repos()),
      files: (folder) => Effect.promise(() => plain.files(folder)),
      about: (folder) => Effect.sync(() => plain.about(folder)),
      pick: (ask, clues) => Effect.promise(() => pick(plain, ask, clues)),
      plain,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
