// The pr-stacks feature: the `agent-pr-stack` command, run by the gh shim after `gh pr create` and by the hook after
// T3's pull_request_create, makes pull requests that build on each other a real GitHub stack.
import { Layer } from 'effect';
import { PrStacksGitClient } from './git.client.ts';
import { PrStacksGithubClient } from './github.client.ts';
import { PrStacksRelatedService } from './related.service.ts';
import { PrStacksRunClient } from './run.client.ts';
import { PrStacksService, type Budget } from './service.ts';

export { PrStackFailed } from './errors.ts';
export { hookAnswer, hookOpened } from './utils/hook.ts';
export { PrStacksGitClient, PrStacksGithubClient, PrStacksRunClient, PrStacksService };

const git = PrStacksGitClient.layer;

// The service over the given GitHub (the real one through gh by default).
export const prStacksLayer = (
  github: Layer.Layer<PrStacksGithubClient> = PrStacksGithubClient.layer,
  budget?: Budget,
) =>
  PrStacksService.layer(budget).pipe(
    Layer.provide(PrStacksRelatedService.layer),
    Layer.provide(Layer.mergeAll(git, github)),
  );
