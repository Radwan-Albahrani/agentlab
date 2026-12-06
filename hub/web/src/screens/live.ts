import { useDocketBoard, useDocketBoards } from '../api/docket';
import { useNav, useNowBoard } from '../api/queries';
import { agentName, hostNames } from '../lib/hostAgent';
import type { DocketCard } from '../api/types';
import { isRunning, runLabel, runNote, STEPS, stepOf } from '../lib/docket';
import { plural, span } from '../lib/format';
import { useNow } from '../lib/useNow';

/** One live process for a LiveCard: an issue's run on a board, or an agent busy with chats. */
export interface Live {
  key: string;
  agent: string;
  /** The agent is the host agent: its own mark, never a hue. */
  host?: boolean;
  title: string;
  step: string;
  waiting: boolean;
  elapsed: string;
  steps?: readonly string[];
  at?: number;
  to: string;
}

const agentOf = (c: DocketCard) => (c.assignee?.kind === 'agent' ? c.assignee.agent : c.assigneeName || 'agent');

function fromIssue(c: DocketCard, now: number): Live {
  return {
    key: c.id,
    agent: agentOf(c),
    title: `${c.identifier} ${c.title}`,
    step: c.waitsOn === 'you' ? (c.ask?.text ?? 'Waiting on you') : runNote(c) || runLabel(c),
    waiting: c.waitsOn === 'you',
    elapsed: span(Math.max(0, now - c.entered / 1000))
      .split(' ')
      .slice(0, 2)
      .join(' '),
    steps: STEPS,
    at: Math.min(stepOf(c), STEPS.length - 1),
    to: `/docket/${c.identifier}`,
  };
}

/** What runs right now: the first board's issue runs (their steps), else the agents' running chats (counts only). */
export function useLive(): { live: Live[]; loading: boolean } {
  const boards = useDocketBoards();
  const first = boards.data?.boards.find((b) => b.counts.working > 0 || b.counts.waiting > 0)?.key ?? '';
  const board = useDocketBoard(first);
  const now = useNowBoard();
  const hosts = hostNames(useNav().data?.agents);
  const at = useNow();
  const runs = (board.data?.issues ?? [])
    .filter((c) => isRunning(c) && !c.archived)
    .map((c) => fromIssue(c, at))
    .map((l) => (hosts.has(l.agent) ? { ...l, host: true } : l));
  const chats = (now.data?.agents ?? [])
    .filter((a) => a.running + a.background > 0)
    .map((a): Live => ({
      key: `agent ${a.name}`,
      agent: a.name,
      ...(hosts.has(a.name) ? { host: true } : {}),
      title: agentName({ name: a.name, host: hosts.has(a.name) }),
      step: a.waiting > 0 ? `${plural(a.waiting, 'chat')} asking` : `${plural(a.running + a.background, 'chat')} running`,
      waiting: a.waiting > 0,
      elapsed: '',
      to: `/agents/${a.name}`,
    }));
  return { live: [...runs, ...chats], loading: boards.isPending || now.isPending };
}
