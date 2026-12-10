// The `watch` command: the owner's PR watches from T3, through the Accounts app on loopback with the agent's Accounts
// key (the same owner routes the hub uses). A watch started here posts to no chat app. Allowing a watch's plan (the
// connectors its checks read, a release call that isn't read-only), a merge or an undo is the owner's, signed by the hub
// or their chat app, so never from here.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { KEY_HEADER, PORT } from '@agentlab/core/accounts';
import { CallError, client, type Client } from '@agentlab/core';
import { watchOver, watchOwner, type Verdict, type WatchView } from '@agentlab/core/watch';
import { prRef } from '@agentlab/core/pull-rules';

export type WatchCalls = Pick<Client<typeof watchOwner>, 'list' | 'start' | 'act'>;

export const USAGE = `watch <PR link or owner/repo#N> [hours]   watch a PR to production, then check it there (default 4 h)
watch list                                show the watches and what each is doing
watch stop|check|retry <watch>            stop it, check now, retry after an error
watch extend <watch> <hours>              watch longer (until 24 h after release at most)
watch answer <watch> <how you check production>
<watch> is a watch's id, its PR link, or owner/repo#N.`;

function accountsKey(home: string): string {
  try {
    return readFileSync(join(home, '.config', 'agent', 'accounts-key'), 'utf8').trim();
  } catch {
    return '';
  }
}

export function accountsWatch(home = process.env['HOME'] ?? homedir()): WatchCalls {
  return client(watchOwner, {
    base: `http://127.0.0.1:${PORT}`,
    timeoutMs: 30_000,
    headers: { [KEY_HEADER]: accountsKey(home) },
  });
}

export function hoursOf(word: string | undefined): number | undefined {
  if (word === undefined) return undefined;
  const m = /^(\d{1,2}(?:\.\d)?)\s*h?$/i.exec(word);
  if (!m) throw new Error(`not a number of hours: ${word}`);
  return Number(m[1]);
}

const VERDICT: Record<Verdict, string> = { verified: 'verified', partly: 'partly verified', failed: 'didn’t work' };

const ago = (s: number, now: number) => `${Math.max(0, Math.round((now - s) / 60))} min ago`;

export function line(w: WatchView, now: number): string {
  const need = w.need ? ` (${w.need.kind.replace('_', ' ')}${w.need.server ? `: ${w.need.server}` : ''})` : '';
  const when =
    w.state === 'watching'
      ? `, released ${ago(w.releasedAt, now)}, until ${new Date(w.endsAt * 1000).toISOString()}`
      : '';
  const verdict = w.verdict ? `, ${VERDICT[w.verdict]}` : '';
  const claims = w.claims.map(
    (c) => `\n    ${c.text}: ${c.state.replace('_', ' ')}${c.detail ? ` (${c.detail})` : ''}`,
  );
  const c = w.checks;
  const checks = c.count || c.missed ? `\n    ${checksLine(w, now)}` : '';
  return `${w.id}  ${w.repo}#${w.number}  ${w.state.replace('_', ' ')}${need}${when}${verdict}  ${w.title}${claims.join('')}${checks}`;
}

// How its scheduled checks went: how many, on which model, the last one, and any missed.
function checksLine(w: WatchView, now: number): string {
  const c = w.checks;
  const on = c.model ? ` on ${c.model}` : '';
  const last = c.last ? `, last ${ago(c.last, now)}` : '';
  const missed = c.missed ? `, ${c.missed} missed${c.note ? ` (${c.note})` : ''}` : '';
  return `checks: ${c.count}${on}${last}${missed}`;
}

// The watch a word names: its id, its PR link or owner/repo#N (a running one first).
export function pick(watches: WatchView[], word: string): WatchView {
  const ref = prRef(word);
  const found = watches.filter((w) => w.id === word || (ref && w.repo === ref.repo && w.number === ref.number));
  const live = found.find((w) => !watchOver(w.state)) ?? found[0];
  if (!live) throw new Error(`no watch ${word} (watch list shows them)`);
  return live;
}

export const BY = 'the owner in T3';

// What went wrong, in words for the person at the terminal.
export function failure(error: unknown): string {
  if (error instanceof CallError && error.status === 0)
    return `the Accounts app does not answer (${error.message}); its log is ~/logs/accounts.log`;
  return error instanceof Error ? error.message : String(error);
}
