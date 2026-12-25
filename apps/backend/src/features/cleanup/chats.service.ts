// The cleanup of T3's old chats, in the host agent and in each agent: their Accounts apps delete and archive them
// (retention.service.ts), a batch per call. The host says which chats its companions still work on.
import { join } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { runtime } from '@agentlab/core/runtime';
import { companionChats } from '@agentlab/platform/companion';
import { plural } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { askAccounts } from '@/core/accounts-client.ts';
import { HostContext, type Host } from '@/core/host-context.ts';
import type { RetentionDone } from './retention.service.ts';
import { anyChatsOn } from './utils/retention.ts';
import { HELPER_DAYS, TRANSCRIPT_DAYS } from './utils/sessions.ts';
import { switchesOf } from './utils/switches.ts';

export const RUN_CAP = 300; // chats one run deletes or archives in an agent: a backlog goes over several runs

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

    const retired = (agent: string, cid: string | null, dry: boolean): Effect.Effect<CleanupItem[]> =>
      Effect.promise(async () => {
        const said = companions(agent);
        const items: CleanupItem[] = [];
        const item = (name: string, outcome: CleanupItem['outcome'], why: string): void => {
          items.push({ kind: 'chats', agent, name, outcome, why, bytes: 0 });
        };
        const total = { helpers: 0, reviews: 0, started: 0, archived: 0 };
        let kept: RetentionDone['kept'] = {};
        let stopped = '';
        try {
          for (let first = true, more = true; more; first = false) {
            const max = RUN_CAP - total.helpers - total.reviews - total.started - total.archived;
            const got = await askAccounts(host, agent, cid, runtime.retention, { apply: !dry, max, ...said });
            if (first) kept = got.kept;
            const n = got.helpers + got.reviews + got.started + got.archived;
            total.helpers += got.helpers;
            total.reviews += got.reviews;
            total.started += got.started;
            total.archived += got.archived;
            stopped = got.stopped;
            more = got.more && n > 0 && n < max;
          }
        } catch (error) {
          // an agent that can't say keeps its chats
          item('old chats', 'skipped', `the agent couldn't say: ${String(error).slice(0, 200)}`);
        }
        const did = dry ? 'would be ' : '';
        if (total.helpers)
          item(`${plural(total.helpers, 'old helper chat')} ${did}deleted`, 'cleaned', `quiet ${HELPER_DAYS} days`);
        if (total.reviews)
          item(`${plural(total.reviews, 'old review chat')} ${did}deleted`, 'cleaned', `quiet ${HELPER_DAYS} days`);
        if (total.started)
          item(
            `${plural(total.started, 'old chat')} agentlab started ${did}deleted`,
            'cleaned',
            `quiet ${TRANSCRIPT_DAYS} days`,
          );
        if (total.archived)
          item(
            `${total.archived} of your chats ${did}archived`,
            'cleaned',
            `quiet ${TRANSCRIPT_DAYS} days; unarchive one in T3 to have it back`,
          );
        for (const [why, n] of Object.entries(kept)) item(plural(n, 'chat'), 'skipped', `kept: ${why}`);
        if (stopped) item('old chats', 'failed', `stopped until the next run: ${stopped}`);
        return items;
      });

    // asked first: an older agent would delete chats its owner never switched on
    const tidy = (agent: string, cid: string | null, dry: boolean): Effect.Effect<CleanupItem[]> =>
      Effect.flatMap(switchesOf(host, agent, cid), (on) =>
        anyChatsOn(on) ? retired(agent, cid, dry) : Effect.succeed([]),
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
