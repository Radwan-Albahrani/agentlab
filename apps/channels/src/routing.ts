// Which companion gets an inbound message (design section 2, "Attachments and routing"): the thread's owner first,
// then the attachment whose trigger word or name the message starts with, then the channel's default for a message
// that addresses the channel itself (a DM, the self chat, a bare mention), else nobody. One message reaches at most one
// companion. Hooks may decide whether a message triggers a companion (isTriggered), who takes it (route) and whether
// its sender may give that companion work (canGiveWork); the defaults hold when they don't answer.
import type { Attachment, Channel } from '@agentlab/contracts/channels';
import type { z } from 'zod';
import type { InMessage } from '@agentlab/contracts/channels';
import type { Hooks } from './hooks.ts';

export type Incoming = z.infer<typeof InMessage>;

export type Why = 'thread' | 'trigger' | 'default';

export interface Routed {
  companion: string;
  why: Why;
  message: Incoming; // as the companion gets it: a trigger word that addressed it is cut off the text
}

// An attachment's trigger words: its own, or `/<companion>`.
export function triggersOf(a: Attachment): string[] {
  return a.triggers.length ? a.triggers : [`/${a.companion}`];
}

function startsWith(text: string, word: string): string | null {
  const t = text.trimStart();
  if (t.length < word.length || t.slice(0, word.length).toLowerCase() !== word.toLowerCase()) return null;
  const rest = t.slice(word.length);
  if (rest && !/^[\s,:.!?]/u.test(rest)) return null; // /leafy, not /leafyness
  return rest.replace(/^[\s,:]+/u, '');
}

// The text after the attachment's trigger word or @name, or null when the message doesn't address it.
export function addressed(a: Attachment, text: string): string | null {
  for (const w of [...triggersOf(a), `@${a.name}`]) {
    const rest = startsWith(text, w);
    if (rest !== null) return rest;
  }
  return null;
}

// Why these attachments can't share one channel, or '': two triggers (or names) one message could match both of, a
// companion attached twice, or two defaults. Checked when attachments are applied, so routing never has to choose.
export function collision(attach: readonly Attachment[]): string {
  const words = new Map<string, string>();
  const companions = new Set<string>();
  let defaults = 0;
  for (const a of attach) {
    if (companions.has(a.companion)) return `${a.companion} is attached twice`;
    companions.add(a.companion);
    if (a.default) defaults++;
    for (const w of [...triggersOf(a), `@${a.name}`]) {
      const key = w.toLowerCase();
      const other = words.get(key);
      if (other && other !== a.companion) return `${w} would address both ${other} and ${a.companion}`;
      words.set(key, a.companion);
    }
  }
  return defaults > 1 ? 'a channel has at most one default companion' : '';
}

export interface RouteInput {
  channel: Channel;
  message: Incoming;
  owner: string; // the channel's owner on the app (always allowed)
  threadOwner: (thread: string) => string | null; // affinity, as channels.db has it
}

// May `user` give `a` work here: the owner and its access list, unless its canGiveWork hook says otherwise.
async function mayGiveWork(hooks: Hooks, input: RouteInput, a: Attachment): Promise<boolean> {
  const user = input.message.user ?? '';
  const asked = await hooks.ask(a.hooks, {
    hook: 'canGiveWork',
    channel: input.channel.id,
    user,
    conversation: input.message.channel,
  });
  if (asked) return asked.allow;
  return Boolean(user) && (user === input.owner || a.access.includes(user));
}

async function triggered(hooks: Hooks, input: RouteInput, a: Attachment): Promise<Incoming | null> {
  // the raw text first: an app may already have cut a trigger word it knows off `text` (WhatsApp)
  const rest = addressed(a, input.message.raw_text) ?? addressed(a, input.message.text);
  const asked = await hooks.ask(a.hooks, { hook: 'isTriggered', channel: input.channel.id, message: input.message });
  if (asked) return asked.triggered ? { ...input.message, text: rest ?? input.message.text } : null;
  return rest === null ? null : { ...input.message, text: rest };
}

// The default answer, before any route hook.
async function byDefault(hooks: Hooks, input: RouteInput): Promise<Routed | null> {
  const { channel, message } = input;
  const thread = message.thread ?? message.ts;
  const owner = input.threadOwner(thread);
  const own = channel.attach.find((a) => a.companion === owner);
  if (own) return { companion: own.companion, why: 'thread', message };
  for (const a of channel.attach) {
    const m = await triggered(hooks, input, a);
    if (m) return { companion: a.companion, why: 'trigger', message: m };
  }
  const fallback = channel.attach.find((a) => a.default);
  if (fallback && (message.dm || message.mentioned)) return { companion: fallback.companion, why: 'default', message };
  return null;
}

// The companion that takes `input.message`, or null for nobody.
export async function route(hooks: Hooks, input: RouteInput): Promise<Routed | null> {
  const { channel } = input;
  let routed = await byDefault(hooks, input);
  // the route hook is the picked companion's (else the default's): it may hand the message to another attached
  // companion or to nobody; an answer naming a companion that isn't attached is ignored
  const asker = channel.attach.find((a) => a.companion === routed?.companion) ?? channel.attach.find((a) => a.default);
  if (asker) {
    const asked = await hooks.ask(asker.hooks, {
      hook: 'route',
      channel: channel.id,
      message: input.message,
      fallback: routed?.companion ?? '',
    });
    if (asked?.companion === '') routed = null;
    else if (asked && asked.companion !== routed?.companion) {
      const to = channel.attach.find((a) => a.companion === asked.companion);
      if (to) routed = { companion: to.companion, why: routed?.why ?? 'default', message: input.message };
    }
  }
  if (!routed) return null;
  const a = channel.attach.find((x) => x.companion === routed.companion);
  if (!a || !(await mayGiveWork(hooks, input, a))) return null;
  const kept = await hooks.ask(a.hooks, { hook: 'onInbound', channel: channel.id, message: routed.message });
  if (kept) return kept.message ? { ...routed, message: kept.message } : null;
  return routed;
}
