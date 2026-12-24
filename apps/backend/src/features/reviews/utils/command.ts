// What `review-pr <args>` prints.
import type { ReviewCalls } from '../owner.client.ts';

export const USAGE = `review-pr <PR link or owner/repo#N>        prepare its review and say how to start it
review-pr post <owner/repo#N> <head>       post the finished review of that commit on the pull request`;

export async function reviewOf(api: ReviewCalls, args: string[], cwd: string): Promise<string> {
  const [first = '', pr = '', head = ''] = args;
  if (!first || first === 'help' || first === '--help') return USAGE;
  const said = first === 'post' ? await api.post({ pr, head }) : await api.brief({ pr: first, cwd });
  return said.text;
}
