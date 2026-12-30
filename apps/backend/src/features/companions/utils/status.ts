// What /status says outside a task's thread, made by code from what the companion keeps: at most one line per kind of thing, what matters to the
// asker first. A colleague's answer is built from their own items and bare counts of the queue only; the owner's from all.
import { say } from '@agentlab/platform/chat/when';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { short as clip } from '@/core/utils/text.ts';
import { reviewing as reviews, type ReviewNow, type ReviewsNow } from '@/features/reviews/index.ts';

import { machine, reviewOf, state, type Task } from '@/features/tasks/index.ts';

const SHOWN = 3;

export interface Status {
  md: string;
  plain: string;
}

function lasted(ms: number): string {
  const min = Math.max(1, Math.round(ms / MINUTE_MS));
  if (min < 60) return `${min} min`;
  return min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min / 60} h`;
}

// A guess, so rounded to 5 minutes.
const roughly = (ms: number): string => lasted(Math.max(1, Math.round(ms / (5 * MINUTE_MS))) * 5 * MINUTE_MS);

const link = (r: ReviewNow): string => (r.link ? `[${r.name}](${r.link})` : r.name);

function nth(n: number): string {
  const tens = n % 100;
  const end = tens > 10 && tens < 14 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${end}`;
}

// "Label: a, b, c and 4 more"; nothing with nothing to name.
function row(label: string, items: readonly string[]): string[] {
  if (!items.length) return [];
  const more = items.length - SHOWN;
  return [`${label}: ${items.slice(0, SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}`];
}

const reviewing = (r: ReviewNow): string => (r.since ? `${link(r)} (${lasted(Date.now() - r.since)})` : link(r));

const verdict = (r: ReviewNow): string => `${link(r)} ${r.look === 'changes' ? 'changes requested' : r.look}`;

const titled = (t: Task): string => clip(t.title.replace(/[[\]()<>]/g, ''), 40) || 'a task';

function heldLine(r: ReviewsNow): string[] {
  if (!r.held) return [];
  if (r.held.why === 'sign_in') return ['Reviews are paused until the agent is signed in again.'];
  const until = r.held.until ? ` until ${say(r.held.until, 'near')}` : '';
  return [`Reviews are paused for the usage limit${until}.`];
}

function queueLine(r: ReviewsNow): string[] {
  const { reviewing: busy, waiting } = r.all;
  if (!busy && !waiting) return [];
  const start = r.wait ? ` · ${r.wait.name} should start in about ${roughly(r.wait.ms)}` : '';
  return [`${busy} reviewing, ${waiting} waiting${start}`];
}

// The tasks, reviews aside.
const tasks = (): Task[] => Object.values(state.tasks).filter((t) => !reviewOf(t).id);
const onOwner = (t: Task): boolean => machine.asking(t) || Boolean(t.items?.some((i) => i.state === 'awaiting_owner'));

function since(t: Task): string {
  const at = machine.turn(t).at;
  return at ? ` (${lasted(Date.now() - at)})` : '';
}

// A colleague's own tasks: never a turn of the owner's in them, nor what waits for the owner.
function theirTasks(user: string): string[] {
  return tasks().flatMap((t) => {
    const { kind, user: who } = machine.party(t);
    const by = machine.turn(t).by;
    if (kind !== 'colleague' || who !== user || by === 'owner' || by === 't3') return [];
    if (t.items?.some((i) => i.state === 'awaiting_owner')) return [];
    if (machine.asking(t)) return [`${titled(t)} (waits for your answer)`];
    return machine.running(t) ? [`${titled(t)} (running)`] : [];
  });
}

function colleague(user: string): string[] {
  const r = reviews.reviewsNow(user);
  const own = [
    ...row('Reviewing', r.reviewing.map(reviewing)),
    ...row(
      'Queued',
      r.queued.map((e) => (e.place ? `${link(e)} (${nth(e.place)} in line)` : `${link(e)} (paused)`)),
    ),
    ...row(`Waiting for ${reviews.ownerName()} to answer a question`, r.asking.map(link)),
    ...row('Finished today', r.done.map(verdict)),
    ...row('Your tasks', theirTasks(user)),
  ];
  const off = r.off ? ['Reviews are turned off right now.'] : [];
  const paused = r.authorPaused
    ? ['You paused reviews of your pull requests; say "resume reviews" to turn them on.']
    : [];
  if (!own.length) {
    const [counts] = queueLine(r);
    const queue = counts ? ` (the queue: ${counts})` : '';
    return [...off, ...paused, `Nothing of yours is being reviewed or waiting right now${queue}.`];
  }
  return [...off, ...paused, ...heldLine(r), ...own, ...queueLine(r)];
}

function owner(): string[] {
  const r = reviews.reviewsNow(null);
  const all = tasks();
  const running = all.filter((t) => machine.running(t) && !onOwner(t)).map((t) => `${titled(t)}${since(t)}`);
  const waits = [...r.asking.map((e) => `${link(e)} (a question)`), ...all.filter(onOwner).map(titled)];
  const own = [
    ...row('Reviewing', r.reviewing.map(reviewing)),
    ...row('Next', r.queued.map(link)),
    ...row('Finished today', r.done.map(verdict)),
    ...row('Running', running),
    ...row('Waiting for you', waits),
  ];
  const off = r.off ? ['Reviews for others are turned off.'] : [];
  if (!own.length) return [...off, 'All quiet: nothing is being reviewed, queued, running or waiting for you.'];
  return [...off, ...heldLine(r), ...own, ...queueLine(r)];
}

// The status for this person; null: the owner's, of everything.
export function statusFor(user: string | null): Status {
  const md = (user === null ? owner() : colleague(user)).join('\n');
  return { md, plain: md.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') };
}
