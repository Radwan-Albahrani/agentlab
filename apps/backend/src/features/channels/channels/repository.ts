// channels.db's channels and their attachments: reads and writes only. bun:sqlite answers at once, so the methods
// return values, not effects; the services decide what is allowed.
import { and, eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import type { WhatsappLink, Channel, ChannelSetting } from '@agentlab/core/channels';
import type { ChatApp } from '@agentlab/core/chat-apps';
import { ChannelsDatabase } from '../../../channels/utils/db.ts';
import { attachments, channels, whatsappLinks } from './schema.ts';
import { attachmentsOf, linkOf, linkRow, loadChannels, loadSettings } from './utils/rows.ts';
import { syncChannels } from './utils/sync.ts';

export class ChannelsRepository extends Context.Service<
  ChannelsRepository,
  {
    readonly all: () => Channel[];
    readonly get: (id: string) => Channel | undefined;
    // the cluster's channels diffed in; the ids of those no longer listed, deleted with all their rows
    readonly sync: (list: readonly Channel[], atMs: number) => string[];
    readonly snapshotOf: (id: string) => unknown;
    readonly saveSnapshot: (id: string, snapshot: unknown, atMs: number) => void;
    readonly settings: (companion?: string) => ChannelSetting[];
    // where the companion's apps are: every attachment of its on a channel of `app`
    readonly attachedOn: (companion: string, app: ChatApp) => { channel: string; home: boolean; paused: boolean }[];
    // the one home of a companion: `app`'s attachments become home, its others stop being
    readonly makeHome: (companion: string, app: ChatApp, by: string, atMs: number) => void;
    readonly setPaused: (companion: string, app: ChatApp, paused: boolean, by: string, atMs: number) => void;
    // the owner's id on the app as the transport learnt it ('' : none)
    readonly appOwner: (id: string) => string;
    readonly learnOwner: (id: string, owner: string) => void;
    readonly link: (id: string) => WhatsappLink | null;
    readonly setLink: (id: string, link: WhatsappLink | null) => void;
  }
>()('agentlab/channels/ChannelsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* ChannelsDatabase;
    const of = (channel: string, companion: string) =>
      and(eq(attachments.channelId, channel), eq(attachments.companionId, companion));
    return {
      all: () => loadChannels(db),
      get: (id) => loadChannels(db, id)[0],
      sync: (list, atMs) => syncChannels(db, list, atMs),
      snapshotOf: (id) => db.select({ s: channels.snapshot }).from(channels).where(eq(channels.id, id)).get()?.s,
      saveSnapshot: (id, snapshot, atMs) => {
        db.update(channels).set({ snapshot, updatedMs: atMs }).where(eq(channels.id, id)).run();
      },
      settings: (companion) => loadSettings(db, companion),
      attachedOn: (companion, app) =>
        attachmentsOf(db, companion, app).map((a) => ({ channel: a.channelId, home: a.home, paused: a.paused })),
      makeHome: (companion, app, by, atMs) => {
        db.transaction((tx) => {
          const on = new Set(attachmentsOf(db, companion, app).map((a) => a.channelId));
          for (const a of tx.select().from(attachments).where(eq(attachments.companionId, companion)).all())
            tx.update(attachments)
              .set({ home: on.has(a.channelId), settingBy: by, updatedMs: atMs })
              .where(of(a.channelId, companion))
              .run();
        });
      },
      setPaused: (companion, app, paused, by, atMs) => {
        for (const a of attachmentsOf(db, companion, app))
          db.update(attachments)
            .set({ paused, settingBy: by, updatedMs: atMs })
            .where(of(a.channelId, companion))
            .run();
      },
      appOwner: (id) => db.select({ o: channels.appOwner }).from(channels).where(eq(channels.id, id)).get()?.o ?? '',
      learnOwner: (id, owner) => {
        db.update(channels)
          .set({ appOwner: owner || null })
          .where(eq(channels.id, id))
          .run();
      },
      link: (id) => linkOf(db.select().from(whatsappLinks).where(eq(whatsappLinks.channelId, id)).get()),
      setLink: (id, link) => {
        if (!link) {
          db.delete(whatsappLinks).where(eq(whatsappLinks.channelId, id)).run();
          return;
        }
        const row = linkRow(id, link);
        db.insert(whatsappLinks).values(row).onConflictDoUpdate({ target: whatsappLinks.channelId, set: row }).run();
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
