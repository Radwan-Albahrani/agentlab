// Each agent's T3 as its Accounts app tells it (contracts' `runtime`): what a ping says and how busy the agent is
// (counts only), and its failed and paused chats for its owner alone. An answer is kept and asked again behind the
// kept one, so a request never waits on an agent.
import type { Activity, PausedChat, RunningChat, SinceFailing, WatchAsk, Watched } from '@agentlab/core/runtime';
import { text } from '../shapes.ts';
import { pyDumps } from '@agentlab/platform/utils/json';
import { short, lastQuestion, plain } from './text.ts';

export type Json = Record<string, unknown>;
export type { PausedChat, RunningChat, SinceFailing };

// How busy an agent's chats are, from its Accounts app.
export type ActivityOf = (profile: string) => Promise<Activity>;

// The runs whose restart (the resumer's nudge) the agent's owner cancelled, from its Accounts app.
export type CancelledOf = (profile: string) => Promise<string[]>;

// What one ping poll reads of the agent's T3, from its Accounts app.
export type WatchOf = (profile: string, ask: WatchAsk) => Promise<Watched>;

export class T3Activity {
  private readonly activityOf: ActivityOf;
  private readonly cancelledOf: CancelledOf;
  private readonly watchOf: WatchOf;
  private readonly kept = new Map<string, [number, Activity]>(); // agent -> (when answered, its activity)
  private readonly asking = new Map<string, Promise<Activity | undefined>>();
  private readonly cancels = new Map<string, [number, ReadonlySet<string>]>(); // agent -> (when asked, cancelled runs)
  private readonly cancelling = new Set<string>();

  constructor(activityOf: ActivityOf, cancelledOf: CancelledOf, watchOf: WatchOf) {
    this.activityOf = activityOf;
    this.cancelledOf = cancelledOf;
    this.watchOf = watchOf;
  }

  // What one ping poll reads of the agent's T3.
  watch(profile: string, ask: WatchAsk): Promise<Watched> {
    return this.watchOf(profile, ask);
  }

  // The agent's cancelled restarts as last asked, asked again behind the answer once NEWEST_TTL s old (the first look
  // has none yet); an Accounts app that can't answer keeps the last answer.
  cancelled(profile: string): ReadonlySet<string> {
    const kept = this.cancels.get(profile);
    if ((!kept || performance.now() - kept[0] >= NEWEST_TTL * 1000) && !this.cancelling.has(profile)) {
      this.cancelling.add(profile);
      void this.cancelledOf(profile)
        .then(
          (runs) => {
            this.keepCancelled(profile, runs);
          },
          () => undefined,
        )
        .finally(() => this.cancelling.delete(profile));
    }
    return kept?.[1] ?? new Set();
  }

  // A fresh answer: the hub just read the nudges, or cancelled or restored one.
  keepCancelled(profile: string, runs: Iterable<string>): void {
    this.cancels.set(profile, [performance.now(), new Set(runs)]);
  }

  // The agent's last answer, asked again behind it once LIVE_FRESH ms old (the first look has none yet); an agent that
  // can't answer keeps its last one.
  activity(profile: string): Activity | undefined {
    const kept = this.kept.get(profile);
    if (!kept || performance.now() - kept[0] >= LIVE_FRESH) void this.fresh(profile);
    return kept?.[1];
  }

  // The agent's answer asked now (joining one already asked), kept for the sync reads; the last one when it can't say.
  fresh(profile: string): Promise<Activity | undefined> {
    const asked = this.asking.get(profile);
    if (asked) return asked;
    const made = this.activityOf(profile)
      .then(
        (a) => {
          this.kept.set(profile, [performance.now(), a]);
          return a;
        },
        () => this.kept.get(profile)?.[1],
      )
      .finally(() => this.asking.delete(profile));
    this.asking.set(profile, made);
    return made;
  }

  // The first answer of each of these agents that has none yet, so a screen's first look counts its chats.
  async ready(profiles: readonly string[]): Promise<void> {
    await Promise.all(profiles.filter((p) => !this.kept.has(p)).map((p) => this.fresh(p)));
  }

  // The agent's T3 environment id, which its chat links name ('' until known).
  environment(profile: string): string {
    return this.activity(profile)?.environment ?? '';
  }

  // A t3code:// link that opens this chat in the T3 iPhone app ('' until the app is paired).
  threadLink(profile: string, tid: string): string {
    const env = this.environment(profile);
    return env ? `t3code://threads/${encodeURIComponent(env)}/${encodeURIComponent(tid)}` : '';
  }

  // Link to the agent's most recent owner-started chat, or ''.
  newestChatLink(profile: string): string {
    const newest = this.activity(profile)?.newest ?? '';
    return newest ? this.threadLink(profile, newest) : '';
  }

  // How busy the agent is, without the paused chats whose restart the owner cancelled.
  live(profile: string): Live {
    const a = this.activity(profile);
    if (!a) return { ...NO_LIVE };
    const { chats, running, background, waiting, done, failed, recovered } = a;
    const left = this.paused(profile);
    const resets = left.flatMap((p) => (p.resets_at === null ? [] : [p.resets_at]));
    const resumesAt = resets.length ? Math.min(...resets) : null;
    return { chats, running, background, waiting, done, failed, recovered, limited: left.length, resumesAt };
  }

  // The chats a usage limit paused, but those whose restart the owner cancelled; for the agent's owner.
  paused(profile: string, cancelled: ReadonlySet<string> = this.cancelled(profile)): PausedChat[] {
    return (this.activity(profile)?.paused ?? []).filter((c) => !cancelled.has(c.run));
  }

  // The chats that failed in the last hours, for the agent's owner; none until the agent answers.
  failed(profile: string): FailedChat[] {
    return (this.activity(profile)?.failedChats ?? []).map(({ error, said, ...c }) => ({
      ...c,
      reason: short(plain(error), 200) || short(plain(said), 200) || 'It stopped with an error.',
    }));
  }
}

// The runs of these nudges whose restart the owner cancelled.
export const cancelledRuns = (nudges: readonly { run: string; state: string }[]): string[] =>
  nudges.filter((n) => n.state === 'cancelled').map((n) => n.run);

const NO_LIVE: Live = {
  chats: [],
  running: 0,
  background: 0,
  waiting: 0,
  done: 0,
  failed: 0,
  recovered: 0,
  limited: 0,
  resumesAt: null,
};
export const LIVE_FRESH = 2_000; // ms
export const NEWEST_TTL = 10; // s

// A chat that failed in the last hours: what it is, when and why it failed, and whether it has worked since.
export interface FailedChat {
  thread: string;
  title: string;
  at: number; // epoch seconds
  reason: string;
  background: boolean; // started through T3's API, e.g. a companion's review
  since: SinceFailing;
}

export interface Live {
  chats: RunningChat[]; // newest first
  running: number;
  background: number;
  waiting: number;
  done: number;
  failed: number;
  recovered: number; // of the failed, those that finished a run since
  limited: number; // paused by a usage limit until it resets
  resumesAt: number | null; // the soonest reset among them, when one says
}

// The turn item holding a question or approval request's questions and options, from its chat's requestItems.
export function requestItem(items: Json[], rqid: string): Json {
  return items.find((i) => i['requestId'] === rqid) ?? {};
}

// (headline, details) of a question: the headline stays short because iOS previews only ~250 characters.
export function describeQuestion(item: Json): [string, string] {
  const qs = (Array.isArray(item['questions']) ? item['questions'] : []) as Json[];
  if (!qs.length) return ['The agent is waiting for your answer.', ''];
  const head: string[] = [];
  qs.forEach((q, n) => {
    const header = q['header'];
    const tag = header !== undefined && header !== null && header !== '' && header !== 'Question' ? text(header) : '';
    const num = qs.length > 1 ? `${n + 1}/${qs.length} ` : '';
    head.push(`${num}${tag ? `${tag}: ` : ''}${lastQuestion(text(q['question']))}`);
    const options = (Array.isArray(q['options']) ? q['options'] : []) as Json[];
    const labels = options
      .map((o) => short(text(o['label']).replace(/\s*\(Recommended\)/g, ' (recommended)'), 40))
      .slice(0, 5);
    head.push(...labels.map((label, i) => `${i + 1}️⃣ ${label}`));
    if (labels.length && q['multiSelect']) head.push('(pick one or more)');
  });
  const lines: string[] = [];
  const context: string[] = [];
  for (const q of qs) {
    const options = (Array.isArray(q['options']) ? q['options'] : []) as Json[];
    options.forEach((o, i) => {
      const desc = text(o['description']);
      if (desc && desc !== o['label']) lines.push(`${String.fromCodePoint(9312 + i)} ${short(desc, 80)}`);
    });
    if (q['multiSelect']) lines.push('(pick one or more)');
    const asked = text(q['question']).replace(/\s+/g, ' ').trim();
    const question = lastQuestion(asked).replace(/…+$/, '');
    const rest = asked.includes(question) ? asked.replace(question, ' ').trim() : '';
    if (rest.length > 3) context.push(rest.replace(/\s+/g, ' '));
  }
  if (context.length) lines.push(`ℹ︎ ${context.join(' ')}`);
  return [head.join('\n'), lines.join('\n')];
}

export function describeApproval(item: Json): [string, string] {
  let what = '';
  for (const k of ['title', 'reason', 'description', 'command', 'input']) {
    const v = item[k];
    if (typeof v === 'string' && v.trim()) {
      what = v;
      break;
    }
    if (typeof v === 'object' && v !== null && (Array.isArray(v) ? v.length : Object.keys(v).length)) {
      what = pyDumps(v).slice(0, 400);
      break;
    }
  }
  return ['', plain(what) || 'The agent wants permission to continue.'];
}
