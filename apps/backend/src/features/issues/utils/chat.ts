// A card a chat is on: its agent's chat does the work itself, with no run. The mark is one issue link, the chat's own
// T3 link, added by that agent.
import { RUNNING } from '@agentlab/core/docket-model';
import type { RunRow } from '@/core/utils/docket-runs.ts';
import { splitKey } from './history.ts';
import type { IssueRow, LinkRow } from './types.ts';

const LINK = /^t3code:\/\/threads\/[^/?#]+\/([^/?#]+)$/;

export const chatUrl = (environment: string, thread: string): string =>
  `t3code://threads/${encodeURIComponent(environment)}/${encodeURIComponent(thread)}`;

export const isChatUrl = (url: string): boolean => LINK.test(url);

export interface CardChat {
  id: string; // its link's
  url: string;
  thread: string;
  agent: string;
  at: number;
}

// The chat that is on a card now: its link's chat, while the card is in progress and for that chat's agent.
export function chatOn(
  issue: Pick<IssueRow, 'assignee'>,
  statusType: string | undefined,
  links: readonly LinkRow[],
  run?: RunRow,
): CardChat | undefined {
  const chat = chatOf(links, run);
  const agent = issue.assignee?.kind === 'agent' ? issue.assignee.agent : undefined;
  return statusType === 'started' && chat?.agent === agent ? chat : undefined;
}

// The chat a card links to; none while a run works on it, or once a later run took it over.
export function chatOf(links: readonly LinkRow[], run?: RunRow): CardChat | undefined {
  for (const link of links) {
    const thread = LINK.exec(link.url)?.[1];
    const { kind, rest } = splitKey(link.by);
    if (!thread || kind !== 'agent') continue;
    if (run && (RUNNING.includes(run.stage) || run.started > link.at)) return undefined;
    return {
      id: link.id,
      url: link.url,
      thread: decodeURIComponent(thread),
      agent: rest.split('/')[0] ?? '',
      at: link.at,
    };
  }
  return undefined;
}
