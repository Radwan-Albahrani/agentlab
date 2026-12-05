// What a channel's transport gets from the service (the adapter contract's ChannelContext): its secrets, files and rows
// in channels.db, and the defaults for every handling decision, made from the channel's attachments. The transport
// admits anyone some attachment admits and hears every attachment's trigger words; routing then picks one companion.
import { join } from 'node:path';
import type { ChannelContext, ChannelPolicy, ChannelStore } from '@agentlab/chat-adapters';
import { secretsIn } from '@agentlab/chat-adapters/secret';
import { adapter as registered, qualify } from '@agentlab/cluster';
import type { WhatsappLink } from '@agentlab/companion-store';
import type { Channel } from '@agentlab/contracts/channels';
import type { Logger } from '@agentlab/log';
import { and, eq, inArray } from 'drizzle-orm';
import { grants, links, now, owners, store, type Db } from './db/index.ts';
import { triggersOf } from './routing.ts';

export const GUEST_HOLD = 8;

export interface Paths {
  secrets: string; // <secrets>/<channel id>/ holds its secret files
  files: string; // <data>/files/<channel id>/: what the transport downloads
  spool: string; // <data>/spool/: files handed between the service and companions, by companion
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

// The defaults, read from the channel as last applied (`current()`), so an attach or detach applies at once.
export function channelPolicy(db: Db, current: () => Channel, secrets: ChannelContext['secret']): ChannelPolicy {
  const id = (): string => current().id;
  const fromFile = (): string => {
    const { app } = current();
    const file = registered(app).secrets.owner;
    const raw = file ? secrets.optional(file).trim() : '';
    return raw ? qualify(app, raw) : '';
  };
  const owner = (): string => db.select().from(owners).where(eq(owners.channel, id())).get()?.owner ?? fromFile();
  const granted = (companion: string): string[] =>
    db
      .select({ user: grants.user })
      .from(grants)
      .where(and(eq(grants.channel, id()), eq(grants.companion, companion)))
      .all()
      .map((r) => r.user);
  // who the owner's in-chat /allow and /deny change: the channel's default companion, else its only one
  const granting = (): string | null => {
    const { attach } = current();
    return (attach.find((a) => a.default) ?? (attach.length === 1 ? attach[0] : undefined))?.companion ?? null;
  };
  const accessList = (): string[] => [
    ...new Set(current().attach.flatMap((a) => [...a.access, ...granted(a.companion)])),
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
      const companion = granting();
      if (!companion || granted(companion).includes(uid) === on) return false;
      if (on) db.insert(grants).values({ channel: id(), companion, user: uid }).onConflictDoNothing().run();
      else {
        db.delete(grants)
          .where(and(eq(grants.channel, id()), eq(grants.companion, companion), eq(grants.user, uid)))
          .run();
      }
      return true;
    },
    dryRun: () => false,
    feature: () => undefined,
    replaceChannel: () => [],
    guestHold: () => GUEST_HOLD,
    triggers: () => current().attach.flatMap(triggersOf),
  };
}

// The attachment's access list with what the owner granted in the chat.
export function accessWithGrants(db: Db, channel: string, companion: string, access: readonly string[]): string[] {
  const extra = db
    .select({ user: grants.user })
    .from(grants)
    .where(and(eq(grants.channel, channel), eq(grants.companion, companion)))
    .all()
    .map((r) => r.user);
  return [...new Set([...access, ...extra])];
}

// The transport's whole context for `current()`.
export function channelContext(db: Db, current: () => Channel, paths: Paths, log: Logger): ChannelContext {
  const channel = current();
  const secret = secretsIn(join(paths.secrets, channel.id));
  const sole = channel.attach.length === 1 ? channel.attach[0] : undefined;
  return {
    app: channel.app,
    id: channel.id,
    // the signature of what the transport writes on its own (a companion's sends carry its own): its only companion's
    // name, else the channel's label
    name: sole?.name ?? (channel.label || channel.id),
    log,
    secret,
    files: join(paths.files, channel.id),
    agentFiles: join(paths.files, channel.id),
    store: new DbStore(db, channel.id, log),
    policy: channelPolicy(db, current, secret),
  };
}
