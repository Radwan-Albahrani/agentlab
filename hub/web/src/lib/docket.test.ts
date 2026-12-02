import type { DocketCard } from '../api/types';
import {
  ageIn,
  beforeIn,
  columnCards,
  filtersOn,
  groupCards,
  matches,
  moveCard,
  movedIn,
  NO_FILTERS,
  placeOf,
  stageTone,
  statusOf,
  stepFocus,
  stepOf,
} from './docket';

const card = (over: Partial<DocketCard>): DocketCard => ({
  id: 'c1',
  title: 'Fix the login',
  body: '',
  column: 'ready',
  position: 1,
  priority: 0,
  labels: [],
  project: 'app',
  agent: false,
  author: '',
  author_owner: true,
  origin: 'hub',
  stage: '',
  ask: null,
  note: '',
  risk: '',
  reasons: [],
  plan: [],
  thread: '',
  thread_link: '',
  branch: '',
  pr: '',
  pr_url: '',
  verdict: '',
  rounds: 0,
  ci: '',
  live: 0,
  linear_key: '',
  linear_url: '',
  created: 0,
  updated: 0,
  entered: 0,
  waits_on: '',
  synced: 'ok',
  sync_note: '',
  ...over,
});

const NAMES = { backlog: 'Backlog', ready: 'Ready', working: 'Working', review: 'Review', done: 'Done' };

describe('docket', () => {
  it('moves a card between its new neighbours, or to the end, as the agent places it', () => {
    const board = [
      card({ id: 'a', position: 1 }),
      card({ id: 'b', position: 2 }),
      card({ id: 'c', position: 3 }),
      card({ id: 'w', column: 'working', position: 1, entered: 5 }),
    ];
    const ids = (cs: DocketCard[], col: DocketCard['column']) => columnCards(cs, col).map((c) => c.id);
    expect(ids(moveCard(board, 'c', 'ready', 'a', 100), 'ready')).toEqual(['c', 'a', 'b']);
    expect(ids(moveCard(board, 'a', 'ready', 'c', 100), 'ready')).toEqual(['b', 'a', 'c']);
    expect(ids(moveCard(board, 'a', 'ready', null, 100), 'ready')).toEqual(['b', 'c', 'a']);
    const moved = moveCard(board, 'b', 'working', 'w', 100);
    expect(ids(moved, 'working')).toEqual(['b', 'w']);
    expect(moved.find((c) => c.id === 'b')?.entered).toBe(100); // a new column restarts its age
    expect(moveCard(board, 'a', 'ready', 'c', 100).find((c) => c.id === 'a')?.entered).toBe(0);
  });

  it('remembers where a card was, so a move can be undone', () => {
    const board = [card({ id: 'a', position: 1 }), card({ id: 'b', position: 2 })];
    expect(placeOf(board, 'a')).toEqual({ column: 'ready', before: 'b' });
    expect(placeOf(board, 'b')).toEqual({ column: 'ready', before: null });
    expect(placeOf(board, 'x')).toBeNull();
    expect(beforeIn(['b', 'a', 'c'], 'a')).toBe('c');
    expect(beforeIn(['b', 'a', 'c'], 'c')).toBeNull();
    expect(movedIn(['a', 'b', 'c', 'd'], ['a', 'c', 'd', 'b'])).toBe('b');
    expect(movedIn(['a', 'b', 'c', 'd'], ['d', 'a', 'b', 'c'])).toBe('d');
    expect(movedIn(['a', 'b'], ['a', 'b'])).toBeNull();
  });

  it('filters by agent, label, priority, who it waits on and words', () => {
    const c = card({ agent: true, labels: ['backend'], priority: 2, waits_on: 'you', linear_key: 'ENG-12' });
    expect(matches(c, NO_FILTERS)).toBe(true);
    expect(matches(c, { ...NO_FILTERS, agent: 'no' })).toBe(false);
    expect(matches(c, { ...NO_FILTERS, agent: 'yes', label: 'backend', priority: 2, waits: 'you' })).toBe(true);
    expect(matches(c, { ...NO_FILTERS, label: 'ui' })).toBe(false);
    expect(matches(c, { ...NO_FILTERS, priority: 1 })).toBe(false);
    expect(matches(c, { ...NO_FILTERS, q: 'eng-12' })).toBe(true);
    expect(matches(c, { ...NO_FILTERS, q: 'logout' })).toBe(false);
    expect(filtersOn({ ...NO_FILTERS, label: 'x', waits: 'stuck', q: 'words' })).toBe(2);
  });

  it('groups the list by column (all five), status or priority, sorted', () => {
    const board = [
      card({ id: 'u', priority: 1, position: 2 }),
      card({ id: 'n', priority: 0, position: 1, updated: 9 }),
      card({ id: 'y', column: 'working', stage: 'plan_ok', waits_on: 'you', priority: 3 }),
      card({ id: 'r', column: 'working', stage: 'working', position: 2 }),
      card({ id: 'd', column: 'done', stage: 'merged' }),
    ];
    const shape = (g: ReturnType<typeof groupCards>) => g.map((x) => [x.key, x.cards.map((c) => c.id)]);
    expect(shape(groupCards(board, 'column', 'manual', NAMES))).toEqual([
      ['backlog', []],
      ['ready', ['n', 'u']],
      ['working', ['y', 'r']],
      ['review', []],
      ['done', ['d']],
    ]);
    expect(shape(groupCards(board, 'status', 'manual', NAMES))).toEqual([
      ['you', ['y']],
      ['running', ['r']],
      ['idle', ['n', 'u']],
      ['done', ['d']],
    ]);
    expect(shape(groupCards(board, 'column', 'priority', NAMES))[1]).toEqual(['ready', ['u', 'n']]);
    expect(shape(groupCards(board, 'priority', 'updated', NAMES))[0]).toEqual(['1', ['u']]);
  });

  it('reads a run: its step, its tone and its status', () => {
    expect(stepOf(card({ stage: '' }))).toBe(-1);
    expect(stepOf(card({ stage: 'plan_ok' }))).toBe(0);
    expect(stepOf(card({ stage: 'fixing' }))).toBe(3);
    expect(stepOf(card({ stage: 'merged' }))).toBe(5);
    expect(stepOf(card({ stage: 'failed', pr: 'example/app#3' }))).toBe(3); // stopped where it was
    expect(stageTone(card({ stage: 'working' }))).toBe('info');
    expect(stageTone(card({ stage: 'plan_ok', waits_on: 'you' }))).toBe('warn');
    expect(stageTone(card({ stage: 'failed', waits_on: 'stuck' }))).toBe('bad');
    expect(statusOf(card({ column: 'done', stage: 'merged' }))).toBe('done');
    expect(ageIn(card({ entered: 0 }), 3 * 86400 + 7200)).toBe('3 d');
  });

  it('steps the keyboard focus through the cards, held at the ends', () => {
    expect(stepFocus(['a', 'b', 'c'], null, 1)).toBe('a');
    expect(stepFocus(['a', 'b', 'c'], 'a', 1)).toBe('b');
    expect(stepFocus(['a', 'b', 'c'], 'c', 1)).toBe('c');
    expect(stepFocus(['a', 'b', 'c'], 'a', -1)).toBe('a');
    expect(stepFocus([], 'a', 1)).toBeNull();
  });
});
