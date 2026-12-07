// The run's pull request as GitHub shows it, through the agent's own gh sign-in.
import { Effect } from 'effect';
import { isRecord, str } from '../../files.ts';
import type { Facts, PrState } from '../pipeline.ts';
import type { GitHubFailed } from './errors.ts';
import { GitHub } from './services.ts';

// undefined: the run has no PR, or GitHub's answer could not be read.
export function prState(facts: Facts): Effect.Effect<PrState | undefined, GitHubFailed, GitHub> {
  return Effect.gen(function* prState() {
    if (!facts.pr) return undefined;
    const github = yield* GitHub;
    const fields = 'state,statusCheckRollup,files,isDraft,headRefOid';
    const r = yield* github.gh(['pr', 'view', String(facts.pr.number), '-R', facts.pr.repo, '--json', fields]);
    if (r.code) return undefined;
    return parsed(r.out);
  });
}

function parsed(out: string): PrState | undefined {
  let data: unknown;
  try {
    data = JSON.parse(out);
  } catch {
    return undefined;
  }
  if (!isRecord(data)) return undefined;
  const checks = Array.isArray(data['statusCheckRollup']) ? data['statusCheckRollup'].filter(isRecord) : [];
  const results = new Set(checks.map((c) => (str(c['conclusion']) || str(c['state'])).toUpperCase()));
  const any = (xs: string[]) => xs.some((x) => results.has(x));
  let ci: Facts['ci'] = '';
  if (checks.length) {
    if (any(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT'])) ci = 'failing';
    else if (any(['', 'PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED'])) ci = 'running';
    else ci = 'passing';
  }
  const files = Array.isArray(data['files']) ? data['files'].filter(isRecord).map((f) => str(f['path'])) : [];
  return { state: str(data['state']), ci, files, draft: data['isDraft'] === true, head: str(data['headRefOid']) };
}
