// Vacation mode's daily digest: once a day (and once when the mode ends) the owner gets one very short message in their DM
// with what the team got done, who was reminded of what, how the goals stand and what only they can do, plus a line of
// counts for the replies sent for them. Writing it takes judgment (the team looks report the same thing again and again,
// and the day has to be mapped to the goals), so it is a quiet turn of the agent's, started like a team look: it is given
// the day's facts, may look things up, and sends one message "to": "digest", which the outbox hands to deliver() here. A turn
// that fails or sends nothing is replaced by a plain digest built from the same facts, so the owner always hears.
//
// The owner's reply in the digest's thread is a note (noted(), called by routing.ts): kept next to the goals until the mode
// ends or starts anew, and shown to the next team looks and digest.
//
// Slack-only (the owner's Slack DM): vacation.tick calls it for Slack alone.
import {
  NOTES_MAX,
  NOTE_MAX_CHARS,
  TEAM_EVENTS,
  VACATION_DIGEST_VIA,
  VACATION_EVENTS,
  localOf,
  uniqueLines,
} from '@agentlab/core/vacation-rules';
import { chat, slack } from '@/features/channels/index.ts';
import { COMP, config, log, ownerIn } from '@/core/companion-config.ts';
import { active, event, record, zone } from './vacation-reply.ts';
import * as vacationTeam from './vacation-team.ts';
import {
  keyOf,
  ledger,
  machine,
  prompts,
  save,
  state,
  tasking as tasks,
  type DigestFacts,
  type Item,
  type Task,
} from '@/features/tasks/index.ts';
import { firstSentence } from '@agentlab/platform/chat/text';
import { errorText } from '@agentlab/platform/utils/text';

export const isDigest = (task: Task): boolean => task.audit?.via === VACATION_DIGEST_VIA;

// A digest longer than this is sent back to the agent to shorten (the plain one replaces it when it does not).
const DIGEST_MAX_CHARS = 2000;
// How many of the latest digests take notes in their thread.
const DIGESTS_KEPT = 7;

const count = (stats: Readonly<Record<string, number>>, kind: string): number => stats[kind] ?? 0;

// --- the day's facts --------------------------------------------------------------------------------------------------

// Everything the digest is written from, taken now: what the day holds is emptied, so what happens while the digest is
// written counts toward the next one. The notes go with an ending mode's digest.
function take(when: DigestFacts['when']): DigestFacts {
  const rec = record();
  const t = vacationTeam.team();
  const facts: DigestFacts = {
    when,
    stats: rec.stats,
    report: t.report,
    reminded: t.reminded,
    needs: rec.needs ?? [],
    notes: vacationTeam.notes(),
  };
  rec.stats = {};
  rec.needs = [];
  t.report = [];
  t.reminded = [];
  save();
  if (when === 'ended') clearNotes();
  return facts;
}

// Whether anything at all happened that a digest would tell.
export function empty(f: DigestFacts): boolean {
  const kinds = [
    VACATION_EVENTS.seen,
    VACATION_EVENTS.skipped,
    VACATION_EVENTS.sent,
    VACATION_EVENTS.holding,
    VACATION_EVENTS.failed,
    VACATION_EVENTS.reviews,
    TEAM_EVENTS.nudged,
    TEAM_EVENTS.held,
  ];
  return !kinds.some((k) => count(f.stats, k)) && !f.report.length && !f.reminded.length && !f.needs.length;
}

// The replies sent for the person, as one line of counts ('' when there were none to tell).
export function repliesLine(stats: Readonly<Record<string, number>>): string {
  const n = (kind: string): number => count(stats, kind);
  const came = n(VACATION_EVENTS.seen) + n(VACATION_EVENTS.skipped);
  const reviews = n(VACATION_EVENTS.reviews);
  const parts = [
    came && `${came} came in`,
    n(VACATION_EVENTS.sent) && `${n(VACATION_EVENTS.sent)} answered for you`,
    n(VACATION_EVENTS.holding) && `${n(VACATION_EVENTS.holding)} held for your answer`,
    n(VACATION_EVENTS.skipped) && `${n(VACATION_EVENTS.skipped)} left alone`,
    n(VACATION_EVENTS.failed) && `${n(VACATION_EVENTS.failed)} could not be sent`,
    reviews && `${reviews} asked to stop or pause my reviews (done, not for you)`,
  ].filter(Boolean);
  return parts.length ? `**Replies:** ${parts.join(' · ')}` : '';
}

// The digest when the agent's turn did not write one: the same parts, from the facts as they are (no goals judged).
export function plain(f: DigestFacts): string {
  const part = (head: string, lines: readonly string[]): string =>
    lines.length ? `**${head}**\n${lines.map((l) => `- ${l}`).join('\n')}` : '';
  const held = count(f.stats, TEAM_EVENTS.held);
  return [
    part('Done', uniqueLines(f.report).slice(-8)),
    part('Reminded', [
      ...f.reminded.map((r) => `${r.to}: ${firstSentence(r.text, 100)}`),
      ...(held ? [`${held} more held back by your rules`] : []),
    ]),
    part('Needs you', uniqueLines(f.needs).slice(0, 8)),
  ]
    .filter(Boolean)
    .join('\n\n');
}

// --- writing it -------------------------------------------------------------------------------------------------------

// The digest of the last day (or of the whole time away): nothing at all happened, nothing said.
export async function write(when: DigestFacts['when']): Promise<void> {
  const rec = record();
  const earlier = rec.composing;
  const facts = take(when);
  rec.digest = Date.now();
  rec.digestDay = localOf(rec.digest, zone()).day; // counted for the owner's day, a quiet one too
  save();
  if (earlier) await post(earlier.facts, plain(earlier.facts)); // a turn that never ended: its facts still go out
  if (empty(facts)) return;
  const now = Date.now();
  const folder = `digest-${now}`;
  const s = slack();
  const [task, err] = await vacationTeam.quietChat(
    'Vacation digest',
    (outboxFolder) =>
      prompts.vacationDigest({
        owner: s.name(ownerIn('slack')),
        when,
        matters: vacationTeam.matters(),
        notes: facts.notes,
        report: facts.report,
        reminded: facts.reminded,
        heldBack: count(facts.stats, TEAM_EVENTS.held),
        needs: facts.needs,
        replies: repliesLine(facts.stats).replaceAll('**', ''),
        folder: outboxFolder,
      }),
    folder,
    VACATION_DIGEST_VIA,
    'standard',
  );
  if (!task) {
    log.warn('vacation: the digest turn did not start:', err);
    await post(facts, plain(facts));
    return;
  }
  rec.composing = { task: keyOf(task), facts };
  save();
}

// The digest in the owner's DM: `body` (the agent's, or the plain one) and the replies line. Claims the facts first, so
// two callers never post one digest twice. False when it could not be posted.
async function post(facts: DigestFacts, body: string): Promise<boolean> {
  const rec = record();
  delete rec.composing;
  save();
  const head = facts.when === 'ended' ? 'While you were away' : 'Vacation mode, the last day';
  const text = [body.trim(), repliesLine(facts.stats)].filter(Boolean).join('\n\n');
  const hub = `The full list is on ${config.NAME}'s page in the hub.`;
  const dm = slack().dmOwner();
  try {
    const ts = chat.must(
      await chat.post(dm, null, head, {
        md: `:herb: **${head}**\n${text}`,
        note: facts.when === 'daily' ? `Reply here to leave a note: it is kept with your goals. ${hub}` : hub,
      }),
      'the digest',
    );
    if (facts.when === 'daily') rec.digests = [...(rec.digests ?? []), `${dm} ${ts}`].slice(-DIGESTS_KEPT);
    save();
    event(VACATION_EVENTS.digest, head, { detail: text });
    return true;
  } catch (error) {
    log.warn('vacation: the digest failed:', errorText(error));
    return false;
  }
}

// What the agent's one message "to": "digest" comes to: posted as the digest, or refused (and the plain digest follows when
// the turn ends without a good one).
export async function deliver(task: Task, it: Item): Promise<void> {
  const c = record().composing;
  const text = (it.text ?? '').trim();
  const why =
    !c || c.task !== keyOf(task)
      ? 'no digest is waiting to be written'
      : (it.files ?? []).length
        ? 'a digest carries no files'
        : !text
          ? 'it has no text'
          : text.length > DIGEST_MAX_CHARS
            ? `it is long: write it in under ${DIGEST_MAX_CHARS} characters, fewer lines`
            : '';
  if (why || !c) {
    ledger.move(task, it, 'refused', why);
    return;
  }
  if (await post(c.facts, text)) ledger.move(task, it, 'sent', '', { where: 'the digest' });
  else ledger.move(task, it, 'failed', "couldn't post the digest");
}

// A digest turn ended: if it sent no digest, the plain one goes. Then its finished chat is settled.
tasks.onTurnEnd(async (task, outcome) => {
  if (!isDigest(task)) return;
  await plainFor(keyOf(task));
  await vacationTeam.settleChat(task, outcome);
});

async function plainFor(taskKey: string): Promise<void> {
  const c = record().composing;
  if (c?.task === taskKey) await post(c.facts, plain(c.facts));
}

// Every pass: a digest turn that is gone (a restart took it, it never started tracking) is replaced by the plain digest.
export function tick(later: (what: string, fn: () => Promise<void>) => void): void {
  const c = record().composing;
  if (!c) return;
  const task = state.tasks[c.task];
  if (task && machine.running(task)) return;
  later('vacation digest', () => plainFor(c.task));
}

// --- the owner's notes ------------------------------------------------------------------------------------------------

// The owner wrote in a thread of their DM with the companion: if it is a digest's, the text is a note, acknowledged with a
// reaction. True when it was a note, so nothing else handles it.
export async function noted(ch: string, thread: string, text: string, ts: string): Promise<boolean> {
  // read without making the record: a thread that is no digest's costs nothing
  if (!state.vacation?.digests?.includes(`${ch} ${thread}`) || !active()) return false;
  const rec = record();
  const note = slack().readable(text).trim().slice(0, NOTE_MAX_CHARS);
  if (!note) return true; // nothing to keep (a file alone): still no ask of its own
  rec.notes = [...(rec.notes ?? []), { at: Date.now(), text: note }].slice(-NOTES_MAX);
  save();
  event(TEAM_EVENTS.note, 'A note from you', { detail: JSON.stringify({ text: note }) });
  await chat.react(ch, ts, 'memo');
  return true;
}

// The notes are dropped (the mode ended, or starts anew), and the digests stop taking them.
export function clearNotes(): void {
  const rec = record();
  const had = (rec.notes ?? []).length;
  rec.notes = [];
  rec.digests = [];
  save();
  if (had) COMP.event(TEAM_EVENTS.cleared, 'Notes cleared', {});
}
