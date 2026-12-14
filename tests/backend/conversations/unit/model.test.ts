// A conversation's kind, phase, placement and head are each decided in one place: a row per kind and phase is pinned here.
import { expect, test } from 'bun:test';
import {
  head,
  kindOf,
  line,
  needsYou,
  phaseOf,
  placement,
  view,
  type HeadKind,
  type Kind,
  type PlaceFacts,
} from '#backend/src/features/conversations/index.ts';
import { VACATION_DIGEST_VIA, VACATION_TEAM_VIA, VACATION_VIA } from '#packages/core/src/vacation-rules.ts';

const base = { kind: 'task', via: null, case: null, party: 'owner' };

test('a task row reads as one kind', () => {
  expect(kindOf({ ...base, via: VACATION_TEAM_VIA })).toBe('team_look');
  expect(kindOf({ ...base, via: VACATION_DIGEST_VIA })).toBe('digest');
  expect(kindOf({ ...base, kind: 'review' })).toBe('review');
  expect(kindOf({ ...base, via: VACATION_VIA, party: 'colleague' })).toBe('reply');
  expect(kindOf({ ...base, party: 'errand' })).toBe('errand');
  expect(kindOf({ ...base, case: { head: 'errand' } })).toBe('errand');
  expect(kindOf({ ...base, case: { head: 'x' } })).toBe('case');
  expect(kindOf({ ...base, party: 'colleague' })).toBe('case');
  expect(kindOf(base)).toBe('task');
});

test('a task phase maps to one of the seven conversation phases', () => {
  expect(phaseOf('waiting_owner')).toBe('held');
  expect(phaseOf('waiting_answer')).toBe('held');
  expect(phaseOf('paused')).toBe('stalled');
  expect(phaseOf('answered')).toBe('sent');
  expect(phaseOf('nothing_to_do')).toBe('done');
  expect(phaseOf('stopped')).toBe('done');
  expect(phaseOf('failed')).toBe('failed');
  expect(phaseOf('')).toBe('drafting');
});

test('what needs the owner is a held, failed or stalled conversation', () => {
  const need = (phase: Parameters<typeof phaseOf>[0]) => needsYou(view({ ...base, phase }));
  expect([need('waiting_owner'), need('failed'), need('paused')]).toEqual([true, true, true]);
  expect([need('answered'), need('stopped'), need('')]).toEqual([false, false, false]);
});

test('every phase has its one status line', () => {
  const f = { me: 'Leafy', at: '2:30 PM' };
  expect(line('asked', f)).toBe(':inbox_tray: Leafy has it · asked at 2:30 PM');
  expect(line('drafting', f)).toBe(':seedling: Leafy is working on it');
  expect(line('held', { ...f, held: { n: 2, question: false }, talk: 'talk' })).toBe(
    ':hourglass_flowing_sand: Waiting for you: 2 items in talk',
  );
  expect(line('held', { ...f, held: { n: 1, question: true } })).toBe(
    ':grey_question: Leafy asked you something in the thread',
  );
  expect(line('sent', { ...f, to: 'Sara' })).toBe(':white_check_mark: Sent to Sara at 2:30 PM');
  expect(line('sent', f)).toBe(':white_check_mark: Answered at 2:30 PM');
  expect(line('failed', { ...f, why: 'no key' })).toBe(':x: Failed at 2:30 PM: no key');
  expect(line('stalled', f)).toBe(':double_vertical_bar: Paused'); // no reason known: never the usage limit
  expect(line('stalled', { ...f, why: 'Paused for the usage limit' })).toBe(
    ':double_vertical_bar: Paused for the usage limit',
  );
  expect(line('done', { ...f, ended: 'stopped' })).toBe(':black_square_for_stop: Stopped at 2:30 PM');
  expect(line('done', { ...f, ended: 'nothing' })).toBe(':white_check_mark: Nothing to do · 2:30 PM');
  expect(line('done', f)).toBe(':white_check_mark: Done at 2:30 PM');
});

const place = (kind: Kind, over: Partial<PlaceFacts> = {}) =>
  placement({ kind, group: false, opened: false, toOwner: false, byOwner: false, ...over });

test('every placement row', () => {
  expect([place('case'), place('case', { group: true }), place('case', { group: true, opened: true })]).toEqual([
    'source',
    'private',
    'copy',
  ]);
  expect([place('errand'), place('reply'), place('draft')]).toEqual(['private', 'private', 'private']);
  expect([place('team_look'), place('team_look', { opened: true })]).toEqual(['nothing', 'source']);
  expect([place('digest'), place('digest', { opened: true })]).toEqual(['nothing', 'source']);
  expect([
    place('review'),
    place('review', { group: true }),
    place('review', { group: true, opened: true }),
    place('review', { byOwner: true }),
    place('review', { byOwner: true, group: true, toOwner: true }), // the owner's own held draft stays out of a group
  ]).toEqual(['source', 'private', 'source', 'dm', 'private']);
  expect([place('request'), place('notice')]).toEqual(['dm', 'dm']);
  expect([place('task'), place('task', { group: true }), place('task', { group: true, toOwner: true })]).toEqual([
    'source',
    'source',
    'private',
  ]);
});

const facts = { me: 'Leafy', who: 'Sara', ask: 'Can you review the plan?' };

test('a head is built the same way for every kind', () => {
  const kinds: HeadKind[] = [
    'case',
    'private',
    'errand',
    'reply',
    'team_look',
    'digest',
    'review',
    'draft',
    'request',
    'notice',
    'task',
  ];
  for (const kind of kinds) {
    const h = head({ ...facts, kind, topic: 'Weekly', phase: 'drafting', links: { owner: 'https://x/o' } });
    expect(h.md.length).toBeGreaterThan(0);
    expect(h.title.length).toBeGreaterThan(0);
    expect(h.text.length).toBeGreaterThan(0);
  }
});

test('a case head names who, quotes the ask, links the copy and says where it stands', () => {
  const h = head({
    ...facts,
    kind: 'case',
    where: 'in #general',
    phase: 'held',
    status: { held: { n: 1, question: false } },
    links: { owner: 'https://x/o', source: 'https://x/s' },
  });
  expect(h.md).toBe(
    ':clipboard: **Sara ↔ Leafy** in #general · live copy below · [open the original](https://x/s)\n> Can you review the plan?',
  );
  expect(h.note).toBe(':hourglass_flowing_sand: Waiting for you: 1 item in [🔒 You ↔ Leafy](https://x/o)');
  expect(h.title).toBe('📋 Sara');
});

test('the private head says the status too, so the thread the owner reads shows where it is', () => {
  const h = head({ ...facts, kind: 'private', phase: 'drafting', hint: 'Reply here to steer Leafy' });
  expect(h.note).toBe(':seedling: Leafy is working on it · Reply here to steer Leafy');
  expect(h.md).toContain('**You ↔ Leafy**');
});

test('a long quote is cut with a mark, and a team look and a digest have titles of their own', () => {
  const long = head({ ...facts, kind: 'request', ask: 'x'.repeat(2000), phase: 'held' });
  expect(long.md.length).toBeLessThan(900);
  expect(long.md).toContain('…');
  expect(head({ ...facts, kind: 'team_look', phase: 'done' }).title).toBe('Team look');
  expect(head({ ...facts, kind: 'digest', phase: 'done' }).title).toBe('Digest');
});

test('a review head names the pull request and a draft head the draft', () => {
  expect(
    head({ ...facts, kind: 'review', verb: 'Already on it', topic: 'PR 7', name: 'PR 7', phase: 'drafting' }).md,
  ).toBe(":mag: **Already on it: reviewing PR 7**. I'll keep this updated and reply here when it's done.");
  const draft = head({ ...facts, kind: 'draft', topic: 'Weekly', phase: 'held' });
  expect(draft.title).toBe('Product update: Weekly');
  expect(draft.note).toContain('The preview below is exactly what will be posted.');
});

test('a team look and a digest say what they are while the owner is away', () => {
  expect(head({ ...facts, kind: 'team_look', phase: 'done' }).md).toBe(
    ":mag: **Looking at the team's work** while you are away",
  );
  expect(head({ ...facts, kind: 'digest', phase: 'done' }).md).toBe(
    ':herb: **Writing your digest** while you are away',
  );
});
