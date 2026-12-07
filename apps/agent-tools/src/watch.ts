// The `watch` command: the owner's PR watches from T3, through the Accounts app on loopback with the agent's Accounts
// key (the same owner routes the hub uses). A watch started here posts to no chat app. Allowing a watch's plan (the
// connectors its checks read, a release call that isn't read-only), a merge or an undo is the owner's, signed by the hub
// or their chat app, so never from here.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { KEY_HEADER, PORT } from '@agentlab/contracts/accounts';
import { CallError, client, type Client } from '@agentlab/contracts';
import { watchOwner, type ActInput, type Verdict, type WatchView } from '@agentlab/contracts/watch';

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

function hoursOf(word: string | undefined): number | undefined {
  if (word === undefined) return undefined;
  const m = /^(\d{1,2}(?:\.\d)?)\s*h?$/i.exec(word);
  if (!m) throw new Error(`not a number of hours: ${word}`);
  return Number(m[1]);
}

const VERDICT: Record<Verdict, string> = { verified: 'verified', partly: 'partly verified', failed: 'didn’t work' };

const ago = (s: number, now: number) => `${Math.max(0, Math.round((now - s) / 60))} min ago`;

function line(w: WatchView, now: number): string {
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
function pick(watches: WatchView[], word: string): WatchView {
  const ref = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(word) ?? /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(word);
  const found = watches.filter((w) => w.id === word || (ref && w.repo === ref[1] && w.number === Number(ref[2])));
  const live = found.find((w) => !['done', 'stopped', 'expired'].includes(w.state)) ?? found[0];
  if (!live) throw new Error(`no watch ${word} (watch list shows them)`);
  return live;
}

const BY = 'the owner in T3';

// -> what to print; throws with what went wrong.
export async function watch(args: string[], api: WatchCalls, now = Date.now() / 1000): Promise<string> {
  const [verb = '', target = '', ...rest] = args;
  if (!verb || verb === 'help' || verb === '--help') return USAGE;
  if (verb === 'list') {
    const { watches } = await api.list({});
    return watches.length ? watches.map((w) => line(w, now)).join('\n') : 'No watches yet.';
  }
  if (verb === 'confirm')
    throw new Error('a watch’s plan is allowed by the owner, on the hub or with its button in chat');
  const simple = ['stop', 'check', 'retry'] as const;
  if ((simple as readonly string[]).includes(verb) || verb === 'extend' || verb === 'answer') {
    if (!target) throw new Error(`watch ${verb} needs a watch\n${USAGE}`);
    const { id } = pick((await api.list({})).watches, target);
    let input: ActInput;
    if (verb === 'extend') input = { id, action: 'extend', hours: hoursOf(rest[0]) ?? 1, by: BY };
    else if (verb === 'answer') {
      if (!rest.length) throw new Error('watch answer needs how you check production');
      input = { id, action: 'answer', text: rest.join(' '), by: BY };
    } else input = { id, action: verb as (typeof simple)[number], by: BY };
    return (await api.act(input)).message;
  }
  const hours = hoursOf(target || undefined);
  const r = await api.start({ pr: verb, by: BY, ...(hours !== undefined && { hours }) });
  if (r.again) return `Already watching ${r.repo}#${r.number} (${r.id}).`;
  return `Watching ${r.repo}#${r.number} to production, then ${r.hours} h of checks that it does what it says: ${r.id}. Reading its claims now; watch list or the hub's agent page shows it.`;
}

// The command's run: 0 or 1, what went wrong on stderr.
export async function main(args: string[], api: WatchCalls, out: (t: string) => void, err: (t: string) => void) {
  try {
    out(`${await watch(args, api)}\n`);
    return 0;
  } catch (error) {
    const why =
      error instanceof CallError && error.status === 0
        ? `the Accounts app does not answer (${error.message}); its log is ~/logs/accounts.log`
        : error instanceof Error
          ? error.message
          : String(error);
    err(`watch: ${why}\n`);
    return 1;
  }
}
