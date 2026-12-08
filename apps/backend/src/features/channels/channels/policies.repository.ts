// What each attached companion pushed as its policy for a channel (policies and policy_access): reads and writes only.
import { and, eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import type { Policy } from '@agentlab/core/channels';
import { ChannelsDatabase } from '../../../channels/utils/db.ts';
import { policies, policyAccess } from './schema.ts';
import { loadPolicy } from './utils/rows.ts';

export class PoliciesRepository extends Context.Service<
  PoliciesRepository,
  {
    // null when the companion never pushed one for the channel
    readonly of: (channel: string, companion: string) => Policy | null;
    readonly set: (channel: string, companion: string, policy: Policy, atMs: number) => void;
  }
>()('agentlab/channels/PoliciesRepository', {
  make: Effect.gen(function* make() {
    const db = yield* ChannelsDatabase;
    return {
      of: (channel, companion) => loadPolicy(db, channel, companion),
      set: (channelId, companionId, policy, atMs) => {
        db.transaction((tx) => {
          const row = { dryRun: policy.dryRun, features: policy.features, updatedMs: atMs };
          tx.insert(policies)
            .values({ channelId, companionId, ...row })
            .onConflictDoUpdate({ target: [policies.channelId, policies.companionId], set: row })
            .run();
          tx.delete(policyAccess)
            .where(and(eq(policyAccess.channelId, channelId), eq(policyAccess.companionId, companionId)))
            .run();
          for (const userId of new Set(policy.access))
            tx.insert(policyAccess).values({ channelId, companionId, userId }).run();
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
