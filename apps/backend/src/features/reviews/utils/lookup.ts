// What the review code asks of GitHub and of the companion's tasks before it acts: the App's client, the newest review of a
// pull request and its head commit now.
import { GitHubError, type GitHub } from '@/features/github/index.ts';
import type { Task } from '@/features/tasks/index.ts';
import { github, reviewOf, state } from './host.ts';
import * as pulls from './pulls.ts';

export function now(): number {
  return Date.now() / 1000;
}

// The GitHub App's client; null while its secrets are not set.
export function app(): GitHub | null {
  return github.app();
}

export function noApp(): string {
  return 'the GitHub App is not set up yet (Secrets: github-app-id.txt and github-app-key.pem)';
}

// What anyone who asks for a review hears while the Reviews switch is off.
export const OFF = 'Reviews are turned off right now.';

// [key, task] of the newest review of this PR, or [null, null].
export function latest(prId: string): [string, Task] | [null, null] {
  let best: [string, Task] | [null, null] = [null, null];
  for (const [k, t] of Object.entries(state.tasks)) {
    if (reviewOf(t).id !== prId) continue;
    if (best[1] === null || t.start > best[1].start) best = [k, t];
  }
  return best;
}

// The PR's head commit now, as the App sees it; '' when it cannot tell.
export async function headOf(repo: string, number: number): Promise<string> {
  const a = app();
  if (!a) return '';
  try {
    return (await pulls.facts(a, repo, number)).head;
  } catch (error) {
    if (error instanceof GitHubError) return '';
    throw error;
  }
}
