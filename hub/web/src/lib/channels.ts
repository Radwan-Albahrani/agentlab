import type { ChannelApp, ChannelAttach, ChannelLife, ChannelsPage, MyChannel, Tone } from '../api/types';

/** Where a channel stands, as a pill: its word and tone. */
export const LIFE_PILL: Record<ChannelLife, [string, Exclude<Tone, ''>]> = {
  unconfigured: ['Not set up', 'warn'],
  connecting: ['Connecting…', 'info'],
  pairing: ['Needs you', 'warn'],
  live: ['Live', 'ok'],
  offline: ['Offline', 'bad'],
  failed: ['Failed', 'bad'],
  paused: ['Paused', 'idle'],
  removing: ['Removing…', 'idle'],
  removed: ['Removed', 'idle'],
};

/** A state's pill; no state is the service not answering. */
export const lifePill = (state: ChannelLife | null): [string, Exclude<Tone, ''>] =>
  state ? LIFE_PILL[state] : ['No answer', 'idle'];

/** What the service says about a channel beyond its state: its detail, else why it is down. */
export const lifeLine = (c: Pick<MyChannel, 'detail' | 'reason'>) => c.detail || c.reason || '';

/** Pause stops a running channel; Resume starts a paused one; neither while it goes away or nobody answers. */
export const canPause = (s: ChannelLife | null) => s !== null && !['paused', 'removing', 'removed'].includes(s);
export const canResume = (s: ChannelLife | null) => s === 'paused';

/** A device-paired app's channel (WhatsApp) shows its linking while it isn't linked, or once a code is on its way. */
export const showsLinking = (c: Pick<MyChannel, 'state' | 'link'>, app: Pick<ChannelApp, 'pairing'> | undefined) =>
  app?.pairing === 'device' && (!!c.link || c.state === 'pairing' || c.state === 'unconfigured' || c.state === 'failed');

/** Is any channel on its way somewhere (connecting, going away, a WhatsApp code showing)? */
export const changing = (page: Pick<ChannelsPage, 'mine'> | undefined) =>
  !!page?.mine.some((c) => !!c.link || c.state === 'connecting' || c.state === 'removing' || c.state === 'pairing');

/** The required secrets a channel still needs. */
export const missingSecrets = (c: Pick<MyChannel, 'secrets'>) => c.secrets.filter((s) => s.required && !s.set).length;

const TRIGGER = /^\/[A-Za-z0-9]{1,30}$/;
export const MAX_TRIGGERS = 5;

/** Trigger words as typed ("helper, /h"): each with its /, once each, in the order written. */
export function triggersOf(text: string): string[] {
  const words = text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((w) => (w.startsWith('/') ? w : `/${w}`));
  return words.filter((w, i) => words.findIndex((x) => x.toLowerCase() === w.toLowerCase()) === i);
}

/** Why these triggers can't be saved, as the hub would refuse them; '' when they can. */
export function triggerProblem(triggers: string[]): string {
  if (triggers.length > MAX_TRIGGERS) return 'Five trigger words at most.';
  const bad = triggers.find((t) => !TRIGGER.test(t));
  return bad ? `${bad}: a trigger is a / and up to 30 letters or digits.` : '';
}

/** People's ids as typed or pasted (commas, spaces or lines between them), once each. */
export const accessOf = (text: string) => [...new Set(text.split(/[\s,]+/).filter(Boolean))];

/** "Default · /helper · @Helper": how a companion is called on a channel. */
export const attachLine = (a: Pick<ChannelAttach, 'default' | 'words'>) =>
  [a.default ? 'Default' : '', ...a.words].filter(Boolean).join(' · ');
