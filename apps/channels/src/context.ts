// What a channel's transport gets from the service (the adapter contract's ChannelContext): its secrets, files and rows
// in channels.db, where its app's other end is, and every handling decision, made from the channel's attachments and
// what their companions pushed (their policies). The transport admits anyone some attachment admits and hears every
// attachment's trigger words; routing then picks one companion.
import { join } from 'node:path';
import type { ChannelContext, ChannelPolicy, ChannelStore, Connection } from '@agentlab/platform/chat';
import { secretsIn } from '@agentlab/platform/chat/secret';
import { adapter as registered, qualify } from '@agentlab/core/chat-apps';
import type { WhatsappLink } from '@agentlab/platform/companion';
import { GOWA_PORT, gowaHost, triggersOf, type Attachment, type Channel, type Policy } from '@agentlab/core/channels';
import type { Logger } from '@agentlab/platform/log';
import { and, eq, inArray } from 'drizzle-orm';
import { links, now, owners, policyOf, setPolicy, store, type Db } from './db/index.ts';

export const GUEST_HOLD = 8;

export interface Paths {
  secrets: string; // <secrets>/<channel id>/ holds its secret files
  spool: string; // <data>/spool/: files handed between the service and companions, a folder each; transports save here
}

// channels.db rows of one channel, as the transport's store.
export class DbStore implements ChannelStore {
  private readonly db: Db;
  private readonly channel: string;
  private readonly log: Logger;

  constructor(db: Db, channel: string, log: Logger) {
    this.db = db;
    this.channel = channel;
    this.log = log;
  }

  storeAll(): Record<string, unknown> {
    const rows = this.db.select().from(store).where(eq(store.channel, this.channel)).all();
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  storePut(values: Readonly<Record<string, unknown>>): void {
    this.db.transaction((tx) => {
      for (const [key, value] of Object.entries(values)) {
        tx.insert(store)
          .values({ channel: this.channel, key, value })
          .onConflictDoUpdate({ target: [store.channel, store.key], set: { value } })
          .run();
      }
    });
  }

  storeDelete(keys: readonly string[]): void {
    if (!keys.length) return;
    this.db
      .delete(store)
      .where(and(eq(store.channel, this.channel), inArray(store.key, [...keys])))
      .run();
  }

  event(kind: string, title: string, opts: { detail?: string; ok?: boolean } = {}): void {
    this.log.info(`${kind}: ${title}`, opts.detail ?? '');
  }

  whatsappLink(link: WhatsappLink | null): void {
    if (link) {
      this.db
        .insert(links)
        .values({ channel: this.channel, link, at: now() })
        .onConflictDoUpdate({ target: links.channel, set: { link, at: now() } })
        .run();
    } else this.db.delete(links).where(eq(links.channel, this.channel)).run();
  }
}

// The companion whose decisions a transport takes where only one can decide (dry run, features, the owner's in-chat
// grants): the channel's default companion, else its only one.
export function deciding(channel: Channel): Attachment | null {
  return channel.attach.find((a) => a.default) ?? (channel.attach.length === 1 ? (channel.attach[0] ?? null) : null);
}

// What the transport asks about handling, read from the channel as last applied (`current()`) and what its companions
// pushed (policies), so an attach, a detach or a changed setting applies at once. `granted` tells the deciding companion
// about access the owner gave or took back in the chat, so its own settings keep it.
export function channelPolicy(
  db: Db,
  current: () => Channel,
  secrets: ChannelContext['secret'],
  granted: (companion: string, user: string, on: boolean) => void = () => undefined,
): ChannelPolicy {
  const id = (): string => current().id;
  const fromFile = (): string => {
    const { app } = current();
    const file = registered(app).secrets.owner;
    const raw = file ? secrets.optional(file).trim() : '';
    return raw ? qualify(app, raw) : '';
  };
  const owner = (): string => db.select().from(owners).where(eq(owners.channel, id())).get()?.owner ?? fromFile();
  const decider = (): Policy | null => {
    const a = deciding(current());
    return a ? policyOf(db, id(), a.companion) : null;
  };
  // everyone some attachment admits: its applied list, and its companion's own (not while that one is in dry run)
  const accessList = (): string[] => [
    ...new Set(
      current().attach.flatMap((a) => {
        const p = policyOf(db, id(), a.companion);
        return [...a.access, ...(p && !p.dryRun ? p.access : [])];
      }),
    ),
  ];
  return {
    owner,
    learnOwner: (uid) => {
      if (uid) {
        db.insert(owners)
          .values({ channel: id(), owner: uid })
          .onConflictDoUpdate({ target: owners.channel, set: { owner: uid } })
          .run();
      } else db.delete(owners).where(eq(owners.channel, id())).run();
    },
    hasAccess: (uid) => Boolean(uid) && (uid === owner() || accessList().includes(uid ?? '')),
    accessList,
    giveAccess: (uid, on) => {
      const a = deciding(current());
      if (!a) return false;
      const had = policyOf(db, id(), a.companion) ?? { access: [], dryRun: false, features: {} };
      if (had.access.includes(uid) === on) return false;
      const access = on ? [...had.access, uid] : had.access.filter((u) => u !== uid);
      setPolicy(db, id(), a.companion, { ...had, access });
      granted(a.companion, uid, on);
      return true;
    },
    dryRun: () => decider()?.dryRun ?? false,
    feature: (key) => decider()?.features[key],
    replaceChannel: () => [],
    guestHold: () => GUEST_HOLD,
    triggers: () => current().attach.flatMap(triggersOf),
  };
}

// Where the host put the app's other end for this channel: each WhatsApp channel's own GOWA, whose webhook the service
// serves for all of them (main.ts).
export function connectionOf(channel: Channel): Connection | undefined {
  if (channel.app !== 'whatsapp') return undefined;
  return { base: `http://${gowaHost(channel.id)}:${GOWA_PORT}`, webhook: 'host' };
}

// The transport's whole context for `current()`.
export function channelContext(
  db: Db,
  current: () => Channel,
  paths: Paths,
  log: Logger,
  granted?: (companion: string, user: string, on: boolean) => void,
): ChannelContext {
  const channel = current();
  const secret = secretsIn(join(paths.secrets, channel.id));
  const sole = channel.attach.length === 1 ? channel.attach[0] : undefined;
  const ctx: ChannelContext = {
    app: channel.app,
    id: channel.id,
    // the signature of what the transport writes on its own (a companion's sends carry its own): its only companion's
    // name, else the channel's label
    name: sole?.name ?? (channel.label || channel.id),
    log,
    secret,
    files: paths.spool, // a read names the companion's folder in it (actor.ts spoolFolder)
    agentFiles: paths.spool,
    store: new DbStore(db, channel.id, log),
    policy: channelPolicy(db, current, secret, granted),
  };
  const connection = connectionOf(channel);
  return connection ? { ...ctx, connection } : ctx;
}
