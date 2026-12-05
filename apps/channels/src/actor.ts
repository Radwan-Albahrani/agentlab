// One channel, run: its transport (the adapter from the registry), its lifecycle machine, what it hears routed to one
// attached companion's inbound queue, and the sends its companions queue, checked by their hooks and then the floor.
import { mkdirSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { Action, Button, ChannelContext, Message, PostOptions, Transport } from '@agentlab/chat-adapters';
import { loadAdapter } from '@agentlab/chat-adapters/registry';
import { writingAs } from '@agentlab/chat-adapters/writer';
import { adapter as registered } from '@agentlab/cluster';
import {
  jobKey,
  type Attachment,
  type Channel,
  type ChannelStatus,
  type FailReason,
  type Inbound,
  type Query,
  type Send,
  type Sent,
} from '@agentlab/contracts/channels';
import type { Logger } from '@agentlab/log';
import { eq } from 'drizzle-orm';
import { accessWithGrants, channelContext, type Paths } from './context.ts';
import { channels, contacted, contactedSince, now, ownThread, threadOwner, type Db } from './db/index.ts';
import { NotLive, Refused } from './errors.ts';
import { Floor } from './floor.ts';
import type { Hooks } from './hooks.ts';
import { backoffMs, Lifecycle, RETRY_CAP, type ChannelEvent } from './machine.ts';
import { route, type Incoming } from './routing.ts';

export const WATCH_MS = 5_000; // how often the transport's connection is looked at

// Where inbound events go: the attached companion's queue, deduplicated by job id.
export interface Sink {
  deliver(companion: string, inbound: Inbound, jobId: string): Promise<void>;
}

export type Opener = (ctx: ChannelContext) => Promise<Transport>;

export const openAdapter: Opener = async (ctx) => (await loadAdapter(ctx.app)).transport(ctx);

export interface ActorDeps {
  db: Db;
  paths: Paths;
  log: Logger;
  hooks: Hooks;
  sink: Sink;
  open?: Opener;
  watchMs?: number;
}

// The reason a connect error means the person has to act, or null when trying again may help.
export function fatalReason(error: unknown): Exclude<FailReason, 'retries_exhausted'> | null {
  const text = String(error instanceof Error ? error.message : error).toLowerCase();
  if (/disallowed intents|intents/.test(text)) return 'intents_missing';
  if (text.includes('banned')) return 'banned';
  if (text.includes('locked')) return 'locked';
  if (/invalid_auth|token_revoked|account_inactive|not_authed|unauthorized|401/.test(text)) return 'token_revoked';
  return null;
}

type Look = NonNullable<Extract<Send, { op: 'update' }>['look']>;

// A send's look as the transport's post options, its Markdown signed like its text.
function lookOf(l: Look | undefined, sign: (md: string) => string): PostOptions {
  return {
    ...(l?.md ? { md: sign(l.md) } : {}),
    ...(l?.note ? { note: l.note } : {}),
    ...(l?.buttons ? { buttons: l.buttons.map((b): Button => [b[0], b[1], b[2], b[3]]) } : {}),
    ...(l?.aloud ? { aloud: l.aloud } : {}),
  };
}

export class ChannelActor {
  channel: Channel;
  readonly life: Lifecycle;
  private readonly deps: ActorDeps;
  private readonly log: Logger;
  private readonly floor = new Floor();
  private transport: Transport | null = null;
  private serving: Promise<void> | null = null;
  private watch: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;

  constructor(channel: Channel, deps: ActorDeps) {
    this.channel = channel;
    this.deps = deps;
    this.log = deps.log;
    const row = deps.db.select().from(channels).where(eq(channels.id, channel.id)).get();
    this.life = new Lifecycle(row?.snapshot, (snapshot) => {
      this.save(snapshot);
    });
    this.save(null);
  }

  private save(snapshot: unknown): void {
    const values = { config: this.channel, updated: now(), ...(snapshot ? { snapshot } : {}) };
    this.deps.db
      .insert(channels)
      .values({ id: this.channel.id, ...values })
      .onConflictDoUpdate({ target: channels.id, set: values })
      .run();
  }

  status(): ChannelStatus {
    const { retries, reason } = this.life.context;
    return {
      id: this.channel.id,
      app: this.channel.app,
      state: this.life.state,
      reason: this.life.state === 'failed' ? reason : null,
      retries,
      attached: this.channel.attach.map((a) => a.companion),
    };
  }

  // A move of its machine, told to every attached companion when the state changed.
  private move(event: ChannelEvent): void {
    const before = this.life.state;
    const after = this.life.send(event);
    if (after === before) return;
    this.log.info(`${this.channel.id}: ${before} -> ${after} (${event.type})`);
    if (after === 'offline') this.scheduleRetry();
    void this.tellAll();
  }

  private moveIfCan(event: ChannelEvent): void {
    if (this.life.can(event)) this.move(event);
  }

  private async tellAll(): Promise<void> {
    const status = this.status();
    const key = jobKey(this.channel.id, 'status', status.state, String(Date.now()));
    for (const a of this.channel.attach) {
      await this.deps.sink
        .deliver(a.companion, { kind: 'status', channel: this.channel.id, status }, key)
        .catch((error: unknown) => {
          this.log.warn(`telling ${a.companion} the state failed:`, String(error));
        });
    }
  }

  private configured(): boolean {
    const ctx = channelContext(this.deps.db, () => this.channel, this.deps.paths, this.log);
    return registered(this.channel.app).secrets.required.every((f) => ctx.secret.optional(f) !== '');
  }

  // Starts (or carries on after a restart): connects when its secrets are there and it isn't paused, failed or removed.
  async start(): Promise<void> {
    this.stopping = false;
    const state = this.life.state;
    if (state === 'paused' || state === 'failed' || state === 'removing' || state === 'removed') return;
    if (!this.configured()) {
      this.moveIfCan({ type: 'SECRETS_CLEARED' });
      return;
    }
    if (state === 'unconfigured') this.move({ type: 'SECRETS_SET' });
    if (state === 'offline') {
      this.scheduleRetry();
      return;
    }
    await this.connect();
  }

  private async connect(): Promise<void> {
    await this.closeTransport();
    const ctx = channelContext(this.deps.db, () => this.channel, this.deps.paths, this.log);
    mkdirSync(ctx.files, { recursive: true });
    let t: Transport;
    try {
      t = await (this.deps.open ?? openAdapter)(ctx);
      this.wire(t);
      this.transport = t;
      await t.connect();
    } catch (error) {
      const reason = fatalReason(error);
      this.log.warn(`${this.channel.id}: connecting failed:`, String(error));
      if (reason) this.moveIfCan({ type: 'FATAL', reason });
      else this.moveIfCan({ type: 'DROPPED' });
      return;
    }
    const serving = t.serve().then(
      () => {
        if (!this.stopping && this.serving === serving) this.moveIfCan({ type: 'DROPPED' });
      },
      (error: unknown) => {
        if (this.stopping || this.serving !== serving) return;
        this.log.warn(`${this.channel.id}: the transport stopped:`, String(error));
        const reason = fatalReason(error);
        this.moveIfCan(reason ? { type: 'FATAL', reason } : { type: 'DROPPED' });
      },
    );
    this.serving = serving;
    this.look();
    this.watch ??= setInterval(() => {
      this.look();
    }, this.deps.watchMs ?? WATCH_MS);
    this.watch.unref();
  }

  // The transport's own view of its connection, as machine events.
  look(): void {
    const t = this.transport;
    if (!t) return;
    const up = t.connected();
    const paired = t.paired();
    const state = this.life.state;
    if (state === 'connecting') {
      if (up && paired) this.move({ type: 'CONNECTED' });
      else if (up) this.move({ type: 'PAIRING_NEEDED' });
    } else if (state === 'pairing' && paired) {
      this.move({ type: 'PAIRED' });
      if (up) this.move({ type: 'CONNECTED' });
    } else if (state === 'live') {
      if (!up) this.move({ type: 'DROPPED' });
      else if (!paired) this.move({ type: 'LOGGED_OUT' });
    }
  }

  private scheduleRetry(): void {
    if (this.retry) clearTimeout(this.retry);
    const next = this.life.context.retries + 1;
    this.retry = setTimeout(
      () => {
        this.retry = null;
        if (this.life.state !== 'offline') return;
        if (this.life.context.retries >= RETRY_CAP) {
          this.move({ type: 'GIVE_UP' });
          return;
        }
        this.move({ type: 'RETRY' });
        void this.connect();
      },
      next > RETRY_CAP ? 0 : backoffMs(next),
    );
    this.retry.unref();
  }

  // A person's Pause, Resume, Restart or Remove.
  async control(event: 'PAUSE' | 'RESUME' | 'RESTART' | 'REMOVE'): Promise<ChannelStatus> {
    switch (event) {
      case 'PAUSE':
        this.move({ type: 'PAUSE' });
        await this.closeTransport();
        break;
      case 'RESUME':
        this.move({ type: 'RESUME', configured: this.configured() });
        if (this.life.state === 'connecting') await this.connect();
        break;
      case 'RESTART':
        if (this.life.state === 'failed') this.move({ type: 'RESTART' });
        else if (this.life.state !== 'connecting') throw new Refused(`a ${this.life.state} channel has no Restart`);
        await this.connect();
        break;
      case 'REMOVE':
        this.move({ type: 'REMOVE' });
        await this.closeTransport();
        this.move({ type: 'CLEANED' });
        break;
    }
    return this.status();
  }

  private async closeTransport(): Promise<void> {
    const t = this.transport;
    this.transport = null;
    this.serving = null;
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
    if (!t) return;
    await t.close().catch((error: unknown) => {
      this.log.warn(`${this.channel.id}: close failed:`, String(error));
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.retry) clearTimeout(this.retry);
    await this.closeTransport();
    this.life.stop();
  }

  // --- inbound ------------------------------------------------------------------------------------------------------

  private wire(t: Transport): void {
    t.onMessage(async (m) => {
      await this.heard(m);
    });
    t.onAction(/.*/u, async (a) => {
      await this.pressed(a);
    });
    t.onChange((conversation, ts) => {
      void this.changed(conversation, ts);
    });
  }

  private owner(): string {
    return channelContext(this.deps.db, () => this.channel, this.deps.paths, this.log).policy.owner();
  }

  // The channel as routing sees it: each attachment's access list with what the owner granted in the chat.
  private withGrants(): Channel {
    const attach = this.channel.attach.map((a) => ({
      ...a,
      access: accessWithGrants(this.deps.db, this.channel.id, a.companion, a.access),
    }));
    return { ...this.channel, attach };
  }

  async heard(m: Message): Promise<string | null> {
    if (this.life.state === 'paused' || m.bot) return null;
    const message: Incoming = {
      ...m,
      files: m.files.map((f) => ({ ...f })),
      native: m.native ? { ...m.native } : null,
    };
    const routed = await route(this.deps.hooks, {
      channel: this.withGrants(),
      message,
      owner: this.owner(),
      threadOwner: (thread) => threadOwner(this.deps.db, this.channel.id, m.channel, thread),
    });
    if (!routed) return null;
    contacted(this.deps.db, this.channel.id, m.channel);
    ownThread(this.deps.db, this.channel.id, m.channel, m.thread ?? m.ts, routed.companion);
    await this.deps.sink.deliver(
      routed.companion,
      { kind: 'message', channel: this.channel.id, message: routed.message },
      jobKey(this.channel.id, m.channel, m.ts),
    );
    return routed.companion;
  }

  // A button press goes to the companion that owns its message's thread (it posted the buttons).
  async pressed(a: Action): Promise<string | null> {
    if (this.life.state === 'paused') return null;
    const owner =
      threadOwner(this.deps.db, this.channel.id, a.channel, a.thread ?? a.ts) ??
      threadOwner(this.deps.db, this.channel.id, a.channel, a.ts);
    if (!owner || !this.channel.attach.some((x) => x.companion === owner)) return null;
    await this.deps.sink.deliver(
      owner,
      { kind: 'action', channel: this.channel.id, action: { ...a } },
      jobKey(this.channel.id, a.channel, a.ts, a.action, a.value, String(Date.now())),
    );
    return owner;
  }

  private async changed(conversation: string, ts: string): Promise<void> {
    const owner = threadOwner(this.deps.db, this.channel.id, conversation, ts);
    if (!owner) return;
    const key = jobKey(this.channel.id, conversation, ts, 'change', String(Date.now()));
    await this.deps.sink
      .deliver(owner, { kind: 'change', channel: this.channel.id, conversation, ts }, key)
      .catch((error: unknown) => {
        this.log.warn('a change was not delivered:', String(error));
      });
  }

  // --- outbound -----------------------------------------------------------------------------------------------------

  private attachment(companion: string): Attachment | undefined {
    return this.channel.attach.find((a) => a.companion === companion);
  }

  // Its own conversations with the owner: their id (WhatsApp's self chat) and their DM with the bot.
  private own(): string[] {
    const t = this.transport;
    return [this.owner(), t?.dmOwner() ?? ''].filter(Boolean);
  }

  // One signature per message, its companion's: a transport that signs (SIGNS) signs each send with the writer it runs
  // under (writingAs); elsewhere the app shows the bot as sender, so on a shared channel the words start with the name.
  private signed(t: Transport, a: Attachment, text: string): string {
    return this.channel.attach.length > 1 && !t.SIGNS ? `${a.name}: ${text}` : text;
  }

  // A companion's send: its hooks may change or refuse it, then the floor decides, then the transport sends.
  async send(companion: string, original: Send): Promise<Sent> {
    const refused = (why: string): Sent => ({ ts: null, thread: null, refused: why });
    const a = this.attachment(companion);
    if (!a) return refused(`not sent: ${companion} is not attached to ${this.channel.id}`);
    const state = this.life.state;
    if (state === 'paused' || state === 'removing' || state === 'removed' || state === 'failed') {
      return refused(`not sent: this channel is ${state}`);
    }
    if (state !== 'live' || !this.transport) throw new NotLive(state);
    let send = original;
    const before = await this.deps.hooks.ask(a.hooks, { hook: 'beforeSend', channel: this.channel.id, send });
    if (before) {
      if (!before.send) return refused(before.refused ?? `not sent: ${companion}'s beforeSend hook refused it`);
      send = before.send;
    }
    if (send.conversation !== original.conversation)
      return refused('not sent: a hook may not move a send to another chat');
    send = await this.rendered(a, send);
    const why = this.floor.check({
      app: this.channel.app,
      state: this.life.state,
      own: this.own(),
      send,
      contacted: (conversation, since) => contactedSince(this.deps.db, this.channel.id, conversation, since),
    });
    if (why) return refused(why);
    const t = this.transport;
    const sent = await writingAs(a.name, () => this.deliver(t, a, send));
    if (!sent.ts && !sent.refused) return refused(t.lastError() || 'not sent');
    if (
      sent.ts &&
      (send.op === 'post' || send.op === 'startThread' || send.op === 'upload' || send.op === 'noteOnly')
    ) {
      const thread = sent.thread ?? ('thread' in send ? send.thread : null) ?? sent.ts;
      ownThread(this.deps.db, this.channel.id, send.conversation, thread, companion);
      if (thread !== sent.ts) ownThread(this.deps.db, this.channel.id, send.conversation, sent.ts, companion);
    }
    return sent;
  }

  // The companion's render hook turns Markdown into the text that goes out.
  private async rendered(a: Attachment, send: Send): Promise<Send> {
    const ownMd = send.op === 'turnEnded' || send.op === 'updateCaption';
    const md = ownMd ? send.md : 'look' in send ? send.look?.md : null;
    if (!md) return send;
    const { conversation } = send;
    const got = await this.deps.hooks.ask(a.hooks, { hook: 'render', channel: this.channel.id, conversation, md });
    if (!got) return send;
    if (ownMd) return { ...send, md: got.text };
    // its rendering is the text that goes out, in place of the Markdown
    if ('look' in send && send.look) return { ...send, text: got.text, look: { ...send.look, md: null } };
    return send;
  }

  private async deliver(t: Transport, a: Attachment, send: Send): Promise<Sent> {
    const ok = (ts: string | null, thread: string | null = null): Sent => ({ ts, thread, refused: null });
    const look = (l: Look | undefined): PostOptions => lookOf(l, (md) => this.signed(t, a, md));
    switch (send.op) {
      case 'post': {
        const opts = {
          ...look(send.look),
          ...(send.look?.broadcast ? { broadcast: true } : {}),
          ...(send.look?.noteBelow ? { noteBelow: true } : {}),
        };
        return ok(await t.post(send.conversation, send.thread, this.signed(t, a, send.text), opts));
      }
      case 'update':
        return ok(
          (await t.update(send.conversation, send.ts, this.signed(t, a, send.text), look(send.look))) ? send.ts : null,
        );
      case 'noteOnly':
        return ok(await t.noteOnly(send.conversation, send.thread, send.line));
      case 'react':
        await t.react(send.conversation, send.ts, send.emoji, send.remove ?? false);
        return ok(send.ts);
      case 'delete':
        return ok((await t.delete(send.conversation, send.ts)) ? send.ts : null);
      case 'startThread': {
        const [ts, thread] = await t.startThread(
          send.conversation,
          send.title,
          this.signed(t, a, send.text),
          look(send.look),
        );
        return ok(ts, thread);
      }
      case 'upload': {
        const files = send.files.map((f) => this.spooled(a.companion, f));
        if (files.includes(null))
          return { ts: null, thread: null, refused: 'not sent: a file outside its spool folder' };
        return ok(await t.upload(send.conversation, send.thread, files as string[], send.comment));
      }
      case 'updateCaption':
        await t.updateCaption(send.conversation, send.ts, send.md);
        return ok(send.ts);
      case 'renameThread':
        await t.renameThread(send.conversation, send.thread, send.title);
        return ok(send.thread);
      case 'turnEnded':
        await t.turnEnded(send.conversation, send.ts, send.md, send.outcome);
        return ok(send.ts);
    }
  }

  // A path inside the companion's spool folder, or null (a companion hands over only its own files).
  private spooled(companion: string, path: string): string | null {
    const root = resolve(this.deps.paths.spool, companion);
    const full = resolve(root, path);
    return full.startsWith(root + sep) ? full : null;
  }

  // --- queries ------------------------------------------------------------------------------------------------------

  async query(companion: string, q: Query): Promise<unknown> {
    if (!this.attachment(companion)) throw new Refused(`${companion} is not attached to ${this.channel.id}`);
    const t = this.transport;
    if (!t || this.life.state !== 'live') throw new NotLive(this.life.state);
    switch (q.op) {
      case 'replies':
        return t.replies(q.conversation, q.thread);
      case 'threadMessages':
        return t.threadMessages(q.conversation, q.thread, q.triggerTs, q.since);
      case 'download': {
        const folder = this.spooled(companion, q.folder);
        if (!folder) throw new Refused('a download goes into its spool folder only');
        mkdirSync(folder, { recursive: true });
        return t.download(q.files, folder);
      }
      case 'isAdmin':
        return t.isAdmin(q.conversation, q.user);
      case 'botIn':
        return t.botIn(q.conversation);
      case 'openDm':
        return t.openDm(q.user);
      case 'findUpload':
        return t.findUpload(q.conversation, q.since);
    }
  }
}
