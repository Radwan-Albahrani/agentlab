// The companion's channels on the person's channels service: a RemoteTransport per attached channel,
// keyed as the companion's keyFor says, the one inbound worker that hands each channel its events in order, and the companion's
// policy (who may give it work, dry run, its features per channel) told to each channel whenever it changes.
import { channels as api, companionQueueUser, inboundQueue, type Inbound, type Policy } from '@agentlab/core/channels';
import { invoke } from '@agentlab/core';
import { connection, handle, stopWorkers, workerOf } from '@agentlab/platform/queue';
import type { ConnectionOptions, Worker } from 'bullmq';
import { normalise, type Field } from '@agentlab/platform/companion';
import type { ChatApp } from '@agentlab/core/chat-apps';
import type { SlackTransport } from '@agentlab/platform/chat/slack/transport';
import { RemoteTransport, SEPARATOR, type ChannelLink } from '@agentlab/platform/chat/remote';
import { fileText } from '@/core/files.ts';
import { inboundJob } from '@/features/channels/utils/channel-jobs.ts';
import * as chat from './chat.ts';
import { companion as side } from './companion.ts';
import { channelContext } from './companion-context.ts';
import { Outbox, Service, ServiceLink, SyncLookups } from './link.ts';
import { useSlack } from './slack-ref.ts';

const env = process.env;
export const QUEUE = env['COMPANION_CHANNELS_QUEUE'] || '/channels-queue/valkey.sock'; // the person's channels Valkey

const remotes = new Map<string, { key: string; t: RemoteTransport; link: ChannelLink }>(); // by channel id
let outbox: Outbox | null = null;
let lookups: SyncLookups | null = null;
let inbound: Worker | null = null;
const told = new Map<string, string>(); // the policy last told each channel

// The person's channels queue as the companion's own Valkey user, which reaches only the companion's own queues there.
function channelsQueue(): ConnectionOptions {
  const config = side();
  const password = fileText(config.CHANNELS_QUEUE_KEY).trim();
  return connection(QUEUE, { username: companionQueueUser(config.ID), password });
}

// The service's own link for a channel: its HTTP API, the outbound queue, the lookup thread.
function serviceLink(channel: string): ChannelLink {
  const config = side();
  const service = new Service(config.CHANNELS_URL, config.CHANNELS_KEY);
  outbox ??= new Outbox(channelsQueue(), config.ID);
  lookups ??= new SyncLookups(service, config.log);
  return new ServiceLink({ channel, service, outbox, lookups, log: config.log });
}

// What the owner set on this companion's attachments (home, paused), asked of the service; unchanged while it is down.
export async function learnSettings(): Promise<void> {
  const config = side();
  if (!config.CHANNELS.length) return;
  const service = new Service(config.CHANNELS_URL, config.CHANNELS_KEY);
  try {
    config.useSettings(
      await invoke(api.settings, {}, { base: service.base, headers: service.headers(), timeoutMs: 10_000 }),
    );
  } catch (error) {
    config.log.warn('the channels service did not give its settings:', String(error));
  }
}

// A RemoteTransport per attached channel, plugged into chat (main.ts, before anything speaks through them; tests with
// links of their own).
export function plug(linkFor: (channel: string) => ChannelLink = serviceLink): void {
  const config = side();
  for (const c of config.CHANNELS) {
    const key = config.keyFor(c);
    const link = linkFor(c.channel);
    const t = new RemoteTransport({
      channel: c.channel,
      app: c.app as ChatApp,
      bare: c.bare,
      link,
      spool: config.SPOOL,
      files: config.FILES,
      agentFiles: config.AGENT_FILES,
      log: config.log,
      onDirectory: (it) => {
        config.learnOwner(key, it.owner());
      },
    });
    remotes.set(c.channel, { key, t, link });
    chat.use(key, t);
  }
}

// After connecting: the Slack-only features get the companion's first Slack channel (a Slack transport whose calls go
// through it), and each channel learns the companion's policy.
export async function connected(): Promise<void> {
  const slack = chat.slackTransport();
  const remote = [...remotes.values()].find((r) => r.t === slack);
  if (remote) {
    const ctx = channelContext('slack', remote.key);
    const prefix = remote.t.bare ? null : `${remote.t.id}${SEPARATOR}`;
    const { remoteSlack } = await import('./remote-slack.ts'); // Slack's libraries load only for a companion on Slack
    const it: SlackTransport = remoteSlack(
      ctx,
      { prefix, link: remote.link, spool: side().SPOOL },
      { botUser: () => remote.t.down(remote.t.botUser()), dmOwner: () => remote.t.dmOwner() },
      remote.t.ACTS_AS_OWNER,
    );
    useSlack(it);
  }
  await tellPolicies();
}

// What the companion decides for one channel: the people (of that channel) who may give it work, dry run, and its
// feature settings there, each normalised with its field.
export function policyFor(key: string, t: RemoteTransport): Policy {
  const config = side();
  const access = config
    .accessList()
    .filter((id) => chat.keyOf(id) === key)
    .map((id) => t.down(id));
  const features = Object.fromEntries(
    Object.values<Field>(config.FEATURES).map((f) => [f.key, normalise(f, config.feature(key, f.key))[0]]),
  );
  return { access, dryRun: config.dryRun(), features };
}

// Tell each channel the companion's policy when it changed (start, and every publish beat).
export async function tellPolicies(): Promise<void> {
  for (const { key, t } of remotes.values()) {
    const policy = policyFor(key, t);
    const text = JSON.stringify(policy);
    if (told.get(t.id) === text) continue;
    try {
      await t.pushPolicy(policy);
      told.set(t.id, text);
    } catch (error) {
      side().log.info(`${t.id}: policy not told yet:`, String(error));
    }
  }
}

// One event of a channel, in order: the owner's grant in the chat goes to the companion's settings, the rest to its
// transport.
export async function heard(ev: Inbound): Promise<void> {
  const r = remotes.get(ev.channel);
  if (!r) return; // detached since: agentctl restarts the companion with its channels
  const config = side();
  if (ev.kind === 'grant') {
    config.giveAccess(r.t.up(ev.user), ev.on);
    told.delete(r.t.id);
    return;
  }
  if (ev.kind === 'setting') {
    config.useSetting(ev.channel, ev.home, ev.paused);
    chat.setPaused(config.paused());
    return;
  }
  await r.t.deliver(ev);
}

// Hear the channels: from here on their events reach the handlers wired up (main.ts, just before serving).
export function listen(): void {
  const id = side().ID;
  inbound ??= workerOf(inboundQueue(id), [handle(inboundJob(id), async (ev) => heard(ev))], channelsQueue(), {
    concurrency: 1,
  });
}

export async function close(): Promise<void> {
  if (inbound) await stopWorkers([inbound]);
  inbound = null;
  await outbox?.close();
  lookups?.close();
}
