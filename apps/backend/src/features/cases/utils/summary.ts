// A long case, summarized: once a case's thread passes SUMMARY_AT messages, the agent's quick model writes what was
// asked, what was done, where it stands and what waits on the owner, from the thread itself; every case also gets a
// title from its opening (rewritten with each summary). Both show on the hub's case and on the case head.
import type { LineRow } from '@agentlab/platform/companion';
import { chat } from '../../channels/index.ts';
import { NAME, log } from '../../../entry/companion/config.ts';
import { later } from '../../../companion/later.ts';
import * as machine from '../../../companion/machine.ts';
import * as prompts from '../../../companion/prompts.ts';
import type { Task } from '../../../companion/shapes.ts';
import { keyOf, save } from '../../../companion/state.ts';
import { bridgeClient as t3 } from '../../chats/index.ts';
import { say } from '@agentlab/platform/chat/when';

export const SUMMARY_AT = 25;
export const SUMMARY_EVERY = 15;
export const MAX_CHARS = 24_000; // of transcript sent: the first message (the ask), then the newest that fit
export const TITLE_FROM = 12;

const writing = new Set<string>();
let one: Promise<unknown> = Promise.resolve(); // one quick-model call at a time: a backfill must not flood the agent

export function due(task: Task, count: number): boolean {
  const s = task.summary;
  return count >= SUMMARY_AT && (s === undefined || count - s.count >= SUMMARY_EVERY);
}

function said(r: LineRow): string {
  const d = r.data;
  const files = d.files.length ? ` (files: ${d.files.join(', ')})` : '';
  return `${d.who} (${say(r.at, 'stamp')}): ${d.text}${files}`;
}

// 'Name (time): words' per message, oldest first: the first one always, then the newest that fit MAX_CHARS.
export function transcript(lines: readonly LineRow[]): string[] {
  const all = [...lines]
    .sort((a, b) => a.at - b.at)
    .filter((r) => r.data.state !== 'deleted')
    .map(said);
  const first = all[0];
  if (first === undefined) return [];
  const kept: string[] = [];
  let room = MAX_CHARS - first.length;
  for (const line of all.slice(1).toReversed()) {
    if (line.length > room) break;
    kept.push(line);
    room -= line.length;
  }
  const skipped = all.length - 1 - kept.length;
  return [first, ...(skipped ? [`(${skipped} earlier messages left out)`] : []), ...kept.toReversed()];
}

// Write the case's title (once it has none) and its summary (when due) in the background, one per case at a time.
export function maybe(task: Task, lines: readonly LineRow[], where: string): void {
  const summaryDue = due(task, lines.length);
  const titleDue = !task.headline && lines.length > 0;
  if (!summaryDue && !titleDue) return;
  const k = keyOf(task);
  if (writing.has(k)) return;
  writing.add(k);
  const said = transcript(lines);
  later('case summary', async () => {
    try {
      await write(task, said, lines.length, where, summaryDue);
    } finally {
      writing.delete(k);
    }
  });
}

async function askQuick(prompt: string): Promise<string> {
  const run = one.then(() => t3.triage(prompt));
  one = run.catch(() => undefined);
  const res = await run;
  if (!res.ok) log.warn('quick model refused:', res.error.slice(0, 300));
  return res.ok ? res.text.trim() : '';
}

async function write(task: Task, lines: string[], count: number, where: string, summaryDue: boolean): Promise<void> {
  let changed = false;
  if (summaryDue) {
    const text = await askQuick(prompts.caseSummary(chat.name(chat.owner(task.channel)), NAME, where, lines));
    if (text) {
      task.summary = { text: text.slice(0, 2000), count, at: Date.now() / 1000 };
      changed = true;
    }
  }
  if (summaryDue || !task.headline) {
    const answer = await askQuick(prompts.caseTitle(where, lines.slice(0, TITLE_FROM)));
    const title = (answer.replace(/^["'. \n]+|["'. \n]+$/g, '').split('\n')[0] ?? '').slice(0, 90);
    if (title) {
      task.headline = title;
      changed = true;
    }
  }
  if (changed) {
    save();
    machine.shown(task);
  }
}
