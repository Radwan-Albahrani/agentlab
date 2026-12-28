// What T3 says of the chats cards are on, as the link answers it. T3 lists every chat it has not deleted.
import type { toAgent } from '@agentlab/core/docket-link';
import { PR_OPEN } from '@agentlab/core/runtime';
import type { T3Chat } from '@agentlab/t3';
import type { z } from 'zod';

type Said = z.infer<typeof toAgent.chats.output>['chats'][number];

export function saidOf(threads: readonly string[], found: readonly T3Chat[]): Said[] {
  return threads.map((thread) => {
    const chat = found.find((c) => c.id === thread);
    if (!chat) return { thread, state: 'deleted', quietSince: 0, busy: false };
    const started = found.filter((c) => c.parents.includes(thread));
    return {
      thread,
      state: chat.archived ? 'archived' : 'live',
      quietSince: Math.max(chat.quietSince, ...started.map((c) => c.quietSince)),
      // an open pull request has its own card and watch: it keeps no errand alive
      busy: chat.hold !== '' && chat.hold !== PR_OPEN,
    };
  });
}
