// The host's question to an agent before it cleans any chat of it: what its owner lets the cleanup do. One that can't
// answer, or an older one with no such call or another shape of answer, keeps everything.
import { NO_CHAT_CLEANUP, type ChatCleanup } from '@agentlab/core/chat-cleanup';
import { runtime } from '@agentlab/core/runtime';
import { Effect } from 'effect';
import { askAccounts } from '@/core/accounts-client.ts';
import type { Host } from '@/core/host-context.ts';

// `cid` null: the host agent
export const rulesOf = (host: Host, agent: string, cid: string | null): Effect.Effect<ChatCleanup> =>
  Effect.tryPromise(() => askAccounts(host, agent, cid, runtime.chatCleanup, {})).pipe(
    Effect.orElseSucceed(() => NO_CHAT_CLEANUP),
  );
