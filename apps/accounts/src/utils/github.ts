// The gh calls on a pull request, one form each, for Docket's runs and the PR watches to run through their own gh.
import type { PrRef } from '@agentlab/platform/utils/github-ref';

const pr = (p: PrRef) => [String(p.number), '-R', p.repo];

export const ghPr = {
  view: (p: PrRef, fields: string) => ['pr', 'view', ...pr(p), '--json', fields],
  // out of draft: its review starts
  ready: (p: PrRef) => ['pr', 'ready', ...pr(p)],
  // squashed, and only while `head` is its head commit: never a commit nobody checked
  merge: (p: PrRef, head: string) => ['pr', 'merge', ...pr(p), '--squash', '--match-head-commit', head],
};
