// The cleanup of T3's old chats, in the host agent and in each agent: their Accounts apps delete and archive them
// (retention.service.ts), a batch per call. The host says which chats its companions still work on.
import { join } from 'node:path';
import type { ChatCleanup } from '@agentlab/core/chat-cleanup';
import { CHAT_KINDS, type ChatKind } from '@agentlab/core/cleanup-rules';
import type { CleanupItem } from '@agentlab/core/host';
import { runtime } from '@agentlab/core/runtime';
import { companionChats } from '@agentlab/platform/companion';
import { plural } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { askAccounts } from '@/core/accounts-client.ts';
import { HostContext, type Host } from '@/core/host-context.ts';
import type { RetentionDone } from './retention.service.ts';
import { anyChatsOn, type Act } from './utils/retention.ts';
import { rulesOf } from './utils/rules.ts';

export const RUN_CAP = 300; // chats one run deletes or archives in an agent: a backlog goes over several runs

// what each kind of chat is called in the report
const CALLED: Readonly<Record<ChatKind, string>> = {
  helpers: 'old helper chat',
  reviews: 'old review chat',
  watches: 'old watch chat',
  tasks: 'old companion task chat',
  runs: 'old board run chat',
  other: 'old agentlab chat',
  own: 'of your chats', // counted as "3 of your chats"
};
const ACTED: Readonly<Record<Act, string>> = { archive: 'archived', delete: 'deleted' };

const called = (kind: ChatKind, n: number): string => (kind === 'own' ? `${n} ${CALLED.own}` : plural(n, CALLED[kind]));

export interface CleanupChats {
  readonly tidy: (agent: string, cid: string | null, dry: boolean) => Effect.Effect<CleanupItem[]>;
}

export class CleanupChatsService extends Context.Service<CleanupChatsService, CleanupChats>()(
  'agentlab/cleanup/CleanupChatsService',
) {
  static make(host: Host): CleanupChats {
    const companions = (agent: string): { open: string[]; reviews: string[]; unread: string[] } => {
      const out = { open: [] as string[], reviews: [] as string[], unread: [] as string[] };
      for (const c of host.cluster().companions.filter((x) => x.agent === agent)) {
        const chats = companionChats(join(host.paths.companions, c.name, 'companion.db'));
        if (chats) {
          out.open.push(...chats.open);
          out.reviews.push(...chats.reviews);
        } else out.unread.push(c.name);
      }
      return out;
    };

    const retired = (
      agent: string,
      cid: string | null,
      dry: boolean,
      rules: ChatCleanup,
    ): Effect.Effect<CleanupItem[]> =>
      Effect.promise(async () => {
        const said = companions(agent);
        const items: CleanupItem[] = [];
        const item = (name: string, outcome: CleanupItem['outcome'], why: string): void => {
          items.push({ kind: 'chats', agent, name, outcome, why, bytes: 0 });
        };
        const total = new Map<ChatKind, Record<Act, number>>();
        let acted = 0;
        let kept: RetentionDone['kept'] = {};
        let stopped = '';
        try {
          for (let first = true, more = true; more; first = false) {
            const max = RUN_CAP - acted;
            const got = await askAccounts(host, agent, cid, runtime.retention, { apply: !dry, max, ...said });
            if (first) kept = got.kept;
            let n = 0;
            for (const kind of CHAT_KINDS) {
              const of = got.done[kind];
              if (!of) continue;
              const sum = total.get(kind) ?? { archive: 0, delete: 0 };
              total.set(kind, { archive: sum.archive + of.archive, delete: sum.delete + of.delete });
              n += of.archive + of.delete;
            }
            acted += n;
            stopped = got.stopped;
            more = got.more && n > 0 && n < max;
          }
        } catch (error) {
          // an agent that can't say keeps its chats
          item('old chats', 'skipped', `the agent couldn't say: ${String(error).slice(0, 200)}`);
        }
        const did = dry ? 'would be ' : '';
        for (const [kind, of] of total)
          for (const act of ['delete', 'archive'] as const)
            if (of[act])
              item(
                `${called(kind, of[act])} ${did}${ACTED[act]}`,
                'cleaned',
                `quiet ${plural(rules.chats[kind].days, 'day')}` +
                  (act === 'archive' ? '; unarchive one in T3 to have it back' : ''),
              );
        for (const [why, n] of Object.entries(kept)) item(plural(n, 'chat'), 'skipped', `kept: ${why}`);
        if (stopped) item('old chats', 'failed', `stopped until the next run: ${stopped}`);
        return items;
      });

    // asked first: an older agent would delete chats its owner never turned on
    const tidy = (agent: string, cid: string | null, dry: boolean): Effect.Effect<CleanupItem[]> =>
      Effect.flatMap(rulesOf(host, agent, cid), (rules) =>
        anyChatsOn(rules) ? retired(agent, cid, dry, rules) : Effect.succeed([]),
      );

    return { tidy };
  }

  static readonly layer: Layer.Layer<CleanupChatsService, never, HostContext> = Layer.effect(
    CleanupChatsService,
    Effect.gen(function* make() {
      return CleanupChatsService.of(CleanupChatsService.make(yield* HostContext));
    }),
  );
}
