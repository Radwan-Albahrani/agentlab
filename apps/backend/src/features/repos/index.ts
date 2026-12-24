// The repositories feature: what the owner's GitHub sign-in reaches, and adding the picked ones to the agent (cloned
// into the workspace, made T3 projects), one job each.
import { Layer } from 'effect';
import { ReposController } from './controller.ts';
import { ReposHostService } from './host.service.ts';
import { ReposJobs } from './jobs.ts';
import { ReposRepository } from './repository.ts';
import { ReposService } from './service.ts';

// Over the sign-ins, the workspace and the QA kits.
export const ReposLayer = Layer.mergeAll(ReposController.layer, ReposJobs.layer).pipe(
  Layer.provideMerge(ReposService.layer),
  Layer.provide(Layer.mergeAll(ReposRepository.layer, ReposHostService.layer)),
);

export { ReposController, ReposJobs, ReposRepository, ReposService };
export { type RepoAddRow } from './repository.ts';
export { RepoFailed } from './errors.ts';
export { repoAdds } from './schema.ts';
export { addRepo, REPOS } from './utils/defs.ts';
export { type Reachable, type ReposHost } from './utils/deps.ts';
