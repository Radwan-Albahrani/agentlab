import type { DocketCard, DocketStatus } from '../api/types';
import {
  addDays,
  ageIn,
  beforeIn,
  bulkShown,
  labelChange,
  MINE,
  sameFilters,
  savedFilters,
  selectRange,
  sharedLabels,
  targetsOf,
  toggleIn,
  viewFilters,
  columnCards,
  dueState,
  filtersOn,
  findCard,
  groupCards,
  historyLine,
  insertMention,
  matches,
  matchMentions,
  mentionables,
  mentionQuery,
  moveCard,
  movedIn,
  nextWeek,
  NO_FILTERS,
  orderStatuses,
  placeOf,
  RELATION_LABEL,
  stageTone,
  statusMark,
  stepFocus,
  stepOf,
} from './docket';

const card = (over: Partial<DocketCard>): DocketCard => ({
  id: 'c1',
  number: 1,
  identifier: 'ADM-1',
  title: 'Fix the login',
  body: '',
  status: 'ready',
  position: 1,
  priority: 0,
  labels: [],
  project: 'app',
  assignee: null,
  agent: false,
  persona: '',
  estimate: null,
  due: '',
  parent: '',
  children: [0, 0],
  comments: 0,
  blocked: false,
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

const status = (id: string, type: DocketStatus['type'], position = 0, role: DocketStatus['role'] = ''): DocketStatus => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  type,
  color: '#bec2c8',
  position,
  role,
  linear: '',
  means: '',
  count: 0,
  limit: null,
});

const STATUSES = [
  status('done', 'completed', 0, 'done'),
  status('review', 'started', 1, 'review'),
  status('working', 'started', 0, 'working'),
  status('backlog', 'backlog', 0, 'backlog'),
  status('canceled', 'canceled', 0, 'canceled'),
  status('ready', 'unstarted', 0, 'ready'),
];

describe('docket', () => {
  it('orders statuses by type, then position, and marks each by its type', () => {
    expect(orderStatuses(STATUSES).map((s) => s.id)).toEqual(['backlog', 'ready', 'working', 'review', 'done', 'canceled']);
    expect(statusMark(status('x', 'backlog'))).toEqual({ shape: 'dashed', fill: 0 });
    expect(statusMark(status('x', 'unstarted'))).toEqual({ shape: 'empty', fill: 0 });
    expect(statusMark(status('x', 'started', 0, 'working'))).toEqual({ shape: 'pie', fill: 0.5 });
    expect(statusMark(status('x', 'started', 0, 'review'))).toEqual({ shape: 'pie', fill: 0.75 });
    expect(statusMark(status('x', 'completed'))).toEqual({ shape: 'check', fill: 1 });
    expect(statusMark(status('x', 'canceled'))).toEqual({ shape: 'cross', fill: 1 });
  });

  it('moves a card between its new neighbours, or to the end, as the agent places it', () => {
    const board = [
      card({ id: 'a', position: 1 }),
      card({ id: 'b', position: 2 }),
      card({ id: 'c', position: 3 }),
      card({ id: 'w', status: 'working', position: 1, entered: 5 }),
    ];
    const ids = (cs: DocketCard[], s: string) => columnCards(cs, s).map((c) => c.id);
    expect(ids(moveCard(board, 'c', 'ready', 'a', 100), 'ready')).toEqual(['c', 'a', 'b']);
    expect(ids(moveCard(board, 'a', 'ready', 'c', 100), 'ready')).toEqual(['b', 'a', 'c']);
    expect(ids(moveCard(board, 'a', 'ready', null, 100), 'ready')).toEqual(['b', 'c', 'a']);
    const moved = moveCard(board, 'b', 'working', 'w', 100);
    expect(ids(moved, 'working')).toEqual(['b', 'w']);
    expect(moved.find((c) => c.id === 'b')?.entered).toBe(100); // a new status restarts its age
    expect(moveCard(board, 'a', 'ready', 'c', 100).find((c) => c.id === 'a')?.entered).toBe(0);
  });

  it('remembers where a card was, so a move can be undone', () => {
    const board = [card({ id: 'a', position: 1 }), card({ id: 'b', position: 2 })];
    expect(placeOf(board, 'a')).toEqual({ status: 'ready', before: 'b' });
    expect(placeOf(board, 'b')).toEqual({ status: 'ready', before: null });
    expect(placeOf(board, 'x')).toBeNull();
    expect(beforeIn(['b', 'a', 'c'], 'a')).toBe('c');
    expect(beforeIn(['b', 'a', 'c'], 'c')).toBeNull();
    expect(movedIn(['a', 'b', 'c', 'd'], ['a', 'c', 'd', 'b'])).toBe('b');
    expect(movedIn(['a', 'b'], ['a', 'b'])).toBeNull();
  });

  it('finds an issue by its id or its identifier, in any case', () => {
    const board = [card({ id: 'c7', identifier: 'ENG-12' })];
    expect(findCard(board, 'c7')?.id).toBe('c7');
    expect(findCard(board, 'eng-12')?.id).toBe('c7');
    expect(findCard(board, null)).toBeUndefined();
  });

  it('filters by status, priority, label, assignee, agent, who it waits on and words', () => {
    const c = card({
      agent: true,
      labels: ['Backend'],
      priority: 2,
      waits_on: 'you',
      identifier: 'ENG-12',
      assignee: { id: 'owner', name: 'Radwan' },
    });
    expect(matches(c, NO_FILTERS)).toBe(true);
    expect(matches(c, { ...NO_FILTERS, agent: 'no' })).toBe(false);
    expect(matches(c, { ...NO_FILTERS, agent: 'yes', label: 'backend', priority: 2, waits: 'you', status: 'ready' })).toBe(true);
    expect(matches(c, { ...NO_FILTERS, status: 'done' })).toBe(false);
    expect(matches(c, { ...NO_FILTERS, assignee: 'owner' })).toBe(true);
    expect(matches(c, { ...NO_FILTERS, assignee: 'none' })).toBe(false);
    expect(matches(card({}), { ...NO_FILTERS, assignee: 'none' })).toBe(true);
    expect(matches(c, { ...NO_FILTERS, q: 'eng-12' })).toBe(true);
    expect(matches(c, { ...NO_FILTERS, q: 'backend' })).toBe(true); // a label matches the search
    expect(matches(c, { ...NO_FILTERS, q: 'logout' })).toBe(false);
    expect(filtersOn({ ...NO_FILTERS, label: 'x', waits: 'stuck', q: 'words', priority: 0 })).toBe(3);
  });

  it('groups the list by status (open ones always, closed when they hold some), priority, assignee or label', () => {
    const board = [
      card({ id: 'u', priority: 1, position: 2, labels: ['ui', 'api'], assignee: { id: 'p1', name: 'Sam' } }),
      card({ id: 'n', priority: 0, position: 1, updated: 9, assignee: { id: 'owner', name: 'Radwan' } }),
      card({ id: 'y', status: 'working', priority: 3, labels: ['api'] }),
      card({ id: 'd', status: 'done', due: '2026-12-01' }),
    ];
    const shape = (g: ReturnType<typeof groupCards>) => g.map((x) => [x.key, x.cards.map((c) => c.id)]);
    expect(shape(groupCards(board, 'status', 'manual', STATUSES))).toEqual([
      ['backlog', []],
      ['ready', ['n', 'u']],
      ['working', ['y']],
      ['review', []],
      ['done', ['d']],
    ]);
    expect(shape(groupCards(board, 'status', 'priority', STATUSES))[1]).toEqual(['ready', ['u', 'n']]);
    expect(shape(groupCards(board, 'priority', 'manual', STATUSES))).toEqual([
      ['1', ['u']],
      ['3', ['y']],
      ['0', ['n', 'd']],
    ]);
    expect(groupCards(board, 'assignee', 'manual', STATUSES).map((g) => g.label)).toEqual(['You', 'Sam', 'No assignee']);
    expect(shape(groupCards(board, 'label', 'manual', STATUSES))).toEqual([
      ['api', ['u', 'y']],
      ['ui', ['u']],
      ['', ['n', 'd']],
    ]);
    expect(shape(groupCards(board, 'status', 'due', STATUSES)).at(-1)).toEqual(['done', ['d']]);
  });

  it('reads a run: its step and its tone', () => {
    expect(stepOf(card({ stage: '' }))).toBe(-1);
    expect(stepOf(card({ stage: 'plan_ok' }))).toBe(0);
    expect(stepOf(card({ stage: 'fixing' }))).toBe(3);
    expect(stepOf(card({ stage: 'merged' }))).toBe(5);
    expect(stepOf(card({ stage: 'failed', pr: 'example/app#3' }))).toBe(3); // stopped where it was
    expect(stageTone(card({ stage: 'working' }))).toBe('info');
    expect(stageTone(card({ stage: 'plan_ok', waits_on: 'you' }))).toBe('warn');
    expect(stageTone(card({ stage: 'failed', waits_on: 'stuck' }))).toBe('bad');
    expect(ageIn(card({ entered: 0 }), 3 * 86400 + 7200)).toBe('3 d');
  });

  it('steps the keyboard focus through the cards, held at the ends', () => {
    expect(stepFocus(['a', 'b', 'c'], null, 1)).toBe('a');
    expect(stepFocus(['a', 'b', 'c'], 'a', 1)).toBe('b');
    expect(stepFocus(['a', 'b', 'c'], 'c', 1)).toBe('c');
    expect(stepFocus(['a', 'b', 'c'], 'a', -1)).toBe('a');
    expect(stepFocus([], 'a', 1)).toBeNull();
  });

  it('finds the @word at the caret and who it can name', () => {
    expect(mentionQuery('hey @q', 6)).toEqual({ start: 4, query: 'q' });
    expect(mentionQuery('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionQuery('mail a@b', 8)).toBeNull(); // an address, not a mention
    expect(mentionQuery('hey @qa now', 11)).toBeNull();
    const list = mentionables({
      agent: 'admin',
      people: [
        { id: 'owner', name: 'Radwan', handle: 'radwan', me: true },
        { id: 'p1', name: 'Sam Lee', handle: 'sam', me: false },
        { id: 'p2', name: 'Maya Quinn', handle: 'maya', me: false },
      ],
      personas: [
        {
          id: 'qa',
          name: 'QA',
          handle: 'qa',
          role: 'Tests',
          prompt: '',
          model: 'default',
          tools: [],
          connectors: [],
          container: '',
          color: '#d97706',
          created: 0,
        },
      ],
    });
    expect(list.map((m) => m.handle)).toEqual(['radwan', 'sam', 'maya', 'qa', 'admin']);
    expect(matchMentions(list, 'q').map((m) => m.handle)).toEqual(['qa', 'maya']); // a handle first, then a name's word
    expect(matchMentions(list, 'lee').map((m) => m.handle)).toEqual(['sam']);
    expect(matchMentions(list, '').length).toBe(5);
  });

  it('puts the picked @handle in place of the @word, with one space after', () => {
    expect(insertMention('ask @q', 4, 6, 'qa')).toEqual({ text: 'ask @qa ', caret: 8 });
    expect(insertMention('ask @q about it', 4, 6, 'qa')).toEqual({ text: 'ask @qa about it', caret: 8 });
  });

  it('names relations both ways, and dates: overdue, soon, next week', () => {
    expect(RELATION_LABEL.blocked_by).toBe('Blocked by');
    expect(RELATION_LABEL.duplicated_by).toBe('Duplicated by');
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(dueState('2026-12-01', '2026-12-02')).toBe('overdue');
    expect(dueState('2026-12-04', '2026-12-02')).toBe('soon');
    expect(dueState('2026-12-09', '2026-12-02')).toBe('');
    expect(dueState('', '2026-12-02')).toBe('');
    expect(nextWeek('2026-12-02')).toBe('2026-12-07'); // a Wednesday: the Monday after
    expect(nextWeek('2026-12-07')).toBe('2026-12-14'); // a Monday: the next one
  });

  it('says each history line as a sentence, and leaves comments and reorders to the timeline', () => {
    const name = (id: string) => ({ ready: 'Ready', working: 'Working' })[id] ?? id;
    const issue = (id: string) => (id === 'c2' ? 'ADM-2' : id);
    const line = (kind: string, over: Partial<{ by: string; from: string; to: string; detail: string }> = {}) =>
      historyLine({ at: 0, kind, by: 'owner', from: '', to: '', detail: '', ...over }, name, issue)?.text;
    expect(line('moved', { from: 'ready', to: 'working' })).toBe('You moved it from Ready to Working');
    expect(line('edited', { by: 'linear', detail: 'priority', to: '2' })).toBe('Linear set the priority to High');
    expect(line('edited', { detail: 'body' })).toBe('You changed the description');
    expect(line('edited', { detail: 'parent', to: 'c2' })).toBe('You put it under ADM-2');
    expect(line('assigned', { detail: 'QA' })).toBe('You assigned it to the agent as QA');
    expect(line('related', { from: 'blocks', to: 'c2' })).toBe('You marked it as blocking ADM-2');
    expect(line('asked_companion', { detail: 'QA' })).toBe('You asked QA');
    expect(line('commented')).toBeUndefined();
    expect(line('reordered')).toBeUndefined();
  });

  it('selects one card, a range with Shift, and acts on the selection or else the cursor', () => {
    const order = ['a', 'b', 'c', 'd', 'e'];
    expect(toggleIn(['a'], 'b')).toEqual(['a', 'b']);
    expect(toggleIn(['a', 'b'], 'a')).toEqual(['b']);
    expect(selectRange(order, ['b'], 'b', 'd')).toEqual(['b', 'c', 'd']);
    expect(selectRange(order, ['e'], 'd', 'b')).toEqual(['e', 'b', 'c', 'd']);
    expect(selectRange(order, [], null, 'c')).toEqual(['c']);
    expect(targetsOf(['a', 'b'], 'c')).toEqual(['a', 'b']);
    expect(targetsOf([], 'c')).toEqual(['c']);
    expect(targetsOf([], null)).toEqual([]);
  });

  it('shows a bulk edit at once: status to the end, priority, labels added and taken off, the agent', () => {
    const cards = [
      card({ id: 'a', status: 'ready', position: 1, labels: ['Bug', 'ux'] }),
      card({ id: 'b', status: 'ready', position: 2, labels: ['ux'] }),
      card({ id: 'c', status: 'working', position: 1 }),
    ];
    const moved = bulkShown(cards, ['a', 'b'], { status: 'working', priority: 1 }, 50);
    expect(columnCards(moved, 'working').map((c) => c.id)).toEqual(['c', 'a', 'b']);
    expect(moved.filter((c) => c.priority === 1).map((c) => c.id)).toEqual(['a', 'b']);
    expect(moved.find((c) => c.id === 'c')?.updated).toBe(0);
    const relabelled = bulkShown(cards, ['a', 'b'], { add_labels: ['Docs', 'UX'], remove_labels: ['bug'] }, 50);
    expect(relabelled.map((c) => c.labels)).toEqual([['ux', 'Docs'], ['ux', 'Docs'], []]);
    const agent = bulkShown(cards, ['c'], { agent: true, persona: 'p-qa' }, 50).find((c) => c.id === 'c');
    expect([agent?.agent, agent?.persona]).toEqual([true, 'p-qa']);
    expect(bulkShown(cards, ['a'], { archive: true }, 50).map((c) => c.id)).toEqual(['b', 'c']);
  });

  it('finds the labels every picked card has, and what a pick over them adds and takes off', () => {
    const cards = [card({ labels: ['Bug', 'ux'] }), card({ labels: ['UX', 'docs'] })];
    expect(sharedLabels(cards)).toEqual(['ux']);
    expect(sharedLabels([])).toEqual([]);
    expect(labelChange(['ux'], ['ux', 'Bug'])).toEqual({ add_labels: ['Bug'], remove_labels: [] });
    expect(labelChange(['ux', 'Bug'], ['Bug'])).toEqual({ add_labels: [], remove_labels: ['ux'] });
  });

  it('keeps a view’s filters: only those on are saved, and an older view’s label list still reads', () => {
    const f = { ...NO_FILTERS, priority: 2 as const, label: 'Bug', q: ' sign in ' };
    expect(savedFilters(f)).toEqual({ priority: 2, label: 'Bug', q: 'sign in' });
    expect(viewFilters(savedFilters(f))).toEqual({ ...f, q: 'sign in' });
    expect(viewFilters({ labels: ['Bug'] }).label).toBe('Bug');
    expect(viewFilters({ priority: 9, agent: 'maybe' })).toEqual(NO_FILTERS);
    expect(viewFilters(undefined)).toEqual(NO_FILTERS);
    expect(sameFilters(MINE, { ...NO_FILTERS, assignee: 'owner' })).toBe(true);
    expect(sameFilters(MINE, NO_FILTERS)).toBe(false);
  });
});
