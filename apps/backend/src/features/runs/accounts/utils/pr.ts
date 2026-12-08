// The run's pull request as GitHub shows it, through the agent's own gh sign-in.
import { Effect } from 'effect';
import { asScalarString as str } from '@agentlab/platform/utils/json';
import { checksOf, pulls, records, viewed } from '../../../../accounts/utils/github.ts';
import type { Facts, PrState } from './pipeline.ts';
import type { GitHubFailed } from '../errors.ts';
import { GitHub } from '../layer.ts';

const FIELDS = ['state', 'statusCheckRollup', 'files', 'isDraft', 'headRefOid'];

// undefined: the run has no PR, or GitHub's answer could not be read.
export function prState(facts: Facts): Effect.Effect<PrState | undefined, GitHubFailed, GitHub> {
  return Effect.gen(function* prState() {
    if (!facts.pr) return undefined;
    const github = yield* GitHub;
    const r = yield* github.gh(pulls.view(facts.pr, FIELDS));
    if (r.code) return undefined;
    const data = viewed(r.out);
    if (!data) return undefined;
    return {
      state: str(data['state']),
      ci: checksOf(data['statusCheckRollup']),
      files: records(data['files']).map((f) => str(f['path'])),
      draft: data['isDraft'] === true,
      head: str(data['headRefOid']),
    };
  });
}
