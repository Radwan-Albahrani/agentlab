// What the service takes of the agent: GitHub, the workspace, T3, the QA kits and its queue. host.service.ts makes the
// real one; tests give fakes.
import type { Effect } from 'effect';
import type { QaKit } from '@agentlab/core/qa-kits';
import type { WorkspaceRepo } from '@agentlab/core/docket-repo';
import type { RepoFailed } from '../errors.ts';

export interface Reachable {
  repo: string; // owner/name
  private: boolean;
}

export interface ReposHost {
  readonly github: Effect.Effect<boolean>; // signed in
  // what the sign-in reaches, most recently pushed first
  readonly reachable: Effect.Effect<Reachable[], RepoFailed>;
  readonly workspaceRepos: Effect.Effect<WorkspaceRepo[]>;
  // the repositories that are T3 projects, with their QA kits
  readonly projects: Effect.Effect<readonly QaKit[]>;
  // clones into the workspace's `folder`; nothing is left there when it fails
  readonly clone: (repo: string, folder: string) => Effect.Effect<void, RepoFailed>;
  readonly taken: (folder: string) => boolean; // something is in the workspace under that name
  readonly addProject: (folder: string) => Effect.Effect<void, RepoFailed>; // already one is fine
  // the job that adds `repo`; asking again while it waits or runs changes nothing
  readonly enqueue: (repo: string) => Effect.Effect<void>;
  readonly now: () => number; // epoch ms
}
