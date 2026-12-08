// The person's channels as the cluster says them, diffed into channels.db: a channel the cluster no longer lists is
// deleted (its rows go with it, by cascade), an attachment it no longer lists likewise (its threads and policy go),
// and what stays keeps what the owner set on it (home, paused) and what the service learnt (snapshot, app owner).
import { and, eq } from 'drizzle-orm';
import type { Attachment, Channel } from '@agentlab/core/channels';
import type { ChannelsDb } from '../../../../channels/utils/db.ts';
import { attachmentAccess, attachments, attachmentTriggers, channels } from '../schema.ts';

type Tx = Parameters<Parameters<ChannelsDb['transaction']>[0]>[0];

function syncAttachment(tx: Tx, channelId: string, a: Attachment, atMs: number): void {
  const values = { name: a.name, isDefault: a.default, hooks: a.hooks, updatedMs: atMs };
  tx.insert(attachments)
    .values({ channelId, companionId: a.companion, ...values })
    .onConflictDoUpdate({ target: [attachments.channelId, attachments.companionId], set: values })
    .run();
  tx.delete(attachmentTriggers)
    .where(and(eq(attachmentTriggers.channelId, channelId), eq(attachmentTriggers.companionId, a.companion)))
    .run();
  tx.delete(attachmentAccess)
    .where(and(eq(attachmentAccess.channelId, channelId), eq(attachmentAccess.companionId, a.companion)))
    .run();
  a.triggers.forEach((word, position) => {
    tx.insert(attachmentTriggers)
      .values({ channelId, companionId: a.companion, position, word })
      .onConflictDoNothing()
      .run();
  });
  for (const userId of a.access)
    tx.insert(attachmentAccess).values({ channelId, companionId: a.companion, userId }).onConflictDoNothing().run();
}

// The ids of the channels it deleted.
export function syncChannels(db: ChannelsDb, list: readonly Channel[], atMs: number): string[] {
  return db.transaction((tx) => {
    const wanted = new Set(list.map((c) => c.id));
    const gone = tx
      .select({ id: channels.id })
      .from(channels)
      .all()
      .map((r) => r.id)
      .filter((id) => !wanted.has(id));
    for (const id of gone) tx.delete(channels).where(eq(channels.id, id)).run();
    for (const c of list) {
      const values = { app: c.app, ownerId: c.owner, label: c.label, updatedMs: atMs };
      tx.insert(channels)
        .values({ id: c.id, ...values })
        .onConflictDoUpdate({ target: channels.id, set: values })
        .run();
      const companions = new Set(c.attach.map((a) => a.companion));
      const left = tx
        .select({ companion: attachments.companionId })
        .from(attachments)
        .where(eq(attachments.channelId, c.id))
        .all();
      for (const { companion } of left)
        if (!companions.has(companion))
          tx.delete(attachments)
            .where(and(eq(attachments.channelId, c.id), eq(attachments.companionId, companion)))
            .run();
      for (const a of c.attach) syncAttachment(tx, c.id, a, atMs);
    }
    return gone;
  });
}
