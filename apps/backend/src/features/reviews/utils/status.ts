// Where the reviews stand, read for the "status" answer: the batch's entries as they are, in the order the queue really
// runs them, with a rough wait from how long the recent ones took. Read from the companion's state alone, so it is instant.
import { chat } from '@/features/channels/index.ts';
import { askers, endedBatches, run, verdictOf } from './batch.ts';
import { config, state } from './host.ts';
import { isPaused } from './pause.ts';
import { lineUp } from './queue.ts';
import { short } from './read.ts';
import type { ReviewEntry } from './shapes.ts';
import { look, resetOf, type Look } from './view.ts';

const FEW = 5; // fewer finished reviews than this say nothing about the wait
const RECENT = 20;

// "status" and nothing else (any case, a leading slash and trailing punctuation allowed).
export const statusAsk = (words: string): boolean => /^\/?status[\s\p{P}]*$/iu.test(words.trim());

export interface ReviewNow {
  name: string; // app#12
  link: string;
  look: Look;
  since: number | null; // epoch ms it began, while being reviewed
  place: number | null; // its place in the queue, from 1
}

export interface ReviewsNow {
  reviewing: ReviewNow[];
  queued: ReviewNow[]; // the next to run first
  asking: ReviewNow[]; // waiting for the owner's answer
  done: ReviewNow[]; // finished today, newest first
  all: { reviewing: number; waiting: number }; // the whole queue, whoever's
  held: { why: 'limit' | 'sign_in'; until: number | null } | null;
  off: boolean; // the Reviews switch is off
  authorPaused: boolean; // this person paused the reviews of their own pull requests
  wait: { name: string; ms: number } | null; // until their first queued one starts, roughly
}

const WAITING: ReadonlySet<Look> = new Set(['queued', 'limited', 'signedout', 'paused', 'signin']);

// How long the recent reviews took, the middle one; null with too few to go by.
function median(entries: readonly ReviewEntry[]): number | null {
  const took = entries
    .filter((e) => ['approved', 'changes'].includes(verdictOf(e) ?? '') && e.began && e.ended)
    .toSorted((a, b) => (b.ended ?? 0) - (a.ended ?? 0))
    .slice(0, RECENT)
    .map((e) => (e.ended ?? 0) - (e.began ?? 0))
    .toSorted((a, b) => a - b);
  if (took.length < FEW) return null;
  const mid = Math.floor(took.length / 2);
  return took.length % 2 ? (took[mid] ?? 0) : ((took[mid - 1] ?? 0) + (took[mid] ?? 0)) / 2;
}

// The reviews as `user` may see them: their pull requests' and those they asked for; null: everything (the owner).
export function reviewsNow(user: string | null): ReviewsNow {
  const own = (state.pulls ?? []).filter((p) => user !== null && config.slackForGithub(p.author) === user);
  const ownIds = new Set(own.map((p) => p.id));
  const mine = (e: ReviewEntry): boolean =>
    user === null || ownIds.has(e.id ?? '') || askers(e).some((a) => a.user === user);
  const live = run();
  const line = lineUp();
  const read = (e: ReviewEntry): ReviewNow => ({
    name: short(e.id ?? ''),
    link: e.link || e.url || '',
    look: look(e),
    since: look(e) === 'reviewing' ? (e.began ?? null) : null,
    place: line.includes(e) ? line.indexOf(e) + 1 : null,
  });
  const reviewing = live.filter((e) => look(e) === 'reviewing');
  const waiting = [...line, ...live.filter((e) => WAITING.has(look(e)) && !line.includes(e))];
  const held = waiting.filter((e) => ['limited', 'paused', 'signedout', 'signin'].includes(look(e)));
  const signedOut = held.some((e) => ['signedout', 'signin'].includes(look(e)));
  const ended = [...endedBatches().flatMap((b) => b.prs ?? []), ...live];
  const today = new Date().toDateString();
  const done = new Map<string, ReviewEntry>(); // a pull request's newest end
  for (const e of ended.toSorted((a, b) => (a.ended ?? 0) - (b.ended ?? 0))) {
    const fresh = e.ended && new Date(e.ended).toDateString() === today;
    if (fresh && ['approved', 'changes', 'failed'].includes(verdictOf(e) ?? '') && mine(e)) done.set(e.id ?? '', e);
  }
  const queued = waiting.filter(mine).map(read);
  const took = median(ended);
  const busy = reviewing.filter((e) => !e.off_slot).length;
  const free = Math.max(0, config.reviewSlots() - busy);
  const first = queued.find((r) => r.place !== null);
  const wait =
    user !== null && !held.length && took !== null && first?.place && first.place > free
      ? { name: first.name, ms: ((first.place - free) / config.reviewSlots()) * took }
      : null;
  return {
    reviewing: reviewing.filter(mine).map(read),
    queued,
    asking: live.filter((e) => look(e) === 'waiting' && mine(e)).map(read),
    done: [...done.values()].toReversed().map(read),
    all: { reviewing: reviewing.length, waiting: waiting.length },
    held: held.length ? { why: signedOut ? 'sign_in' : 'limit', until: signedOut ? null : resetOf(held) } : null,
    off: !config.reviewsOn(),
    authorPaused: own.some((p) => isPaused(p.id)),
    wait,
  };
}

export const ownerName = (): string => chat.name(config.owner());
