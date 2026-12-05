import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DocketAct } from '../../api/docket';
import type { DocketBoard, DocketCard, DocketStatus } from '../../api/types';
import { FeedbackProvider } from '../../ui/feedback';
import { DEFAULT_DISPLAY } from './prefs';
import { TodoView } from './TodoView';

const ME = 'me@example.com';
const status = (id: string, type: DocketStatus['type'], role: DocketStatus['role']) => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  type,
  role,
  color: '#bec2c8',
  position: 0,
  linear: '',
  count: 0,
});
const STATUSES = [
  status('backlog', 'backlog', 'backlog'),
  status('ready', 'unstarted', 'ready'),
  status('working', 'started', 'working'),
  status('done', 'completed', 'done'),
];
const NOW = 1_800_000_000;

const card = (id: string, title: string, over: Partial<DocketCard> = {}): DocketCard => ({
  id,
  board: 'b1',
  number: 1,
  identifier: `ENG-${id}`,
  title,
  status: 'ready',
  position: 1,
  priority: 0,
  labels: [],
  project: '',
  assignee: null,
  assigneeName: '',
  estimate: null,
  due: '',
  parent: '',
  children: [0, 0],
  comments: 0,
  blocked: false,
  waitingOn: [],
  closed: false,
  duplicateOf: '',
  cycle: null,
  milestone: null,
  links: 0,
  linearAssignee: null,
  mine: false,
  creator: { kind: 'person', email: ME },
  stage: null,
  halt: null,
  ask: null,
  pr: null,
  note: '',
  picked: '',
  waitsOn: '',
  linear: { key: '', url: '', synced: '' },
  archived: false,
  created: 0,
  updated: 0,
  entered: NOW * 1000,
  ...over,
});

const ISSUES = [
  card('1', 'Book a table', { status: 'backlog' }),
  card('2', 'Find a venue', {
    status: 'working',
    stage: 'working',
    assignee: { kind: 'agent', agent: 'mine' },
    note: 'Checking 4 places',
  }),
  card('3', 'Renew the passport', {
    status: 'working',
    waitsOn: 'you',
    stage: 'planning',
    ask: { kind: 'plan', text: '', at: 1, to: ME, mergeAt: 0 },
  }),
  card('4', 'Cancel the gym', { status: 'done', stage: 'merged' }),
];

const board = (agents: string[]): DocketBoard =>
  ({
    statuses: STATUSES,
    issues: ISSUES,
    jobs: [],
    me: { email: ME, handle: 'me', name: 'Me', agents },
    members: [],
    assignable: [
      { assignee: { kind: 'person', email: ME }, name: 'Me', handle: 'me', owner: ME },
      ...agents.map((agent) => ({ assignee: { kind: 'agent' as const, agent }, name: 'Mine', handle: agent, owner: ME })),
    ],
  }) as unknown as DocketBoard;

function view(agents = ['mine']) {
  const onHandOff = vi.fn<(card: DocketCard) => void>();
  const onOpen = vi.fn<(id: string) => void>();
  const act = vi.fn<DocketAct>(() => Promise.resolve({ message: 'Started: it plans first.', issue: null }));
  render(
    <FeedbackProvider>
      <TodoView
        d={board(agents)}
        cards={ISSUES}
        statuses={STATUSES}
        now={NOW}
        filtered={false}
        selected={[]}
        display={DEFAULT_DISPLAY}
        hidden={0}
        onOpen={onOpen}
        onHandOff={onHandOff}
        act={act}
      />
    </FeedbackProvider>,
  );
  return { onHandOff, onOpen, act };
}

// a finger's drag along a row, as pointer events
function swipe(el: Element, dx: number) {
  const at = { pointerId: 1, pointerType: 'touch', clientY: 100 };
  fireEvent.pointerDown(el, { ...at, clientX: 20 });
  for (const x of [30, 20 + dx / 2, 20 + dx]) fireEvent.pointerMove(el, { ...at, clientX: x });
  fireEvent.pointerUp(el, { ...at, clientX: 20 + dx });
}

beforeAll(() => {
  // jsdom lays nothing out: every row is a phone's width
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 390 });
});

describe('To do', () => {
  it('lists Needs you first, then In progress, To do, Backlog folded, and Done, each with its count', () => {
    localStorage.clear();
    view();
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual([
      'Needs you',
      'In progress',
      'Backlog',
      'Done',
    ]);
    const head = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
    expect(head('Needs you').textContent).toBe('Needs you1');
    expect(head('Backlog').getAttribute('aria-expanded')).toBe('false');
    expect(head('Done').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('list', { name: 'Needs you' }).textContent).toContain('Needs you · approve the plan');
    expect(screen.getByRole('list', { name: 'In progress' }).textContent).toContain('Checking 4 places');
    expect(screen.getByRole('list', { name: 'Done' }).textContent).toContain('Merged');
    expect(screen.queryByRole('list', { name: 'Backlog' })).toBeNull();
  });

  it('opens and folds a section from its head', async () => {
    localStorage.clear();
    view();
    await userEvent.click(screen.getByRole('button', { name: /^Backlog/ }));
    expect(screen.getByRole('list', { name: 'Backlog' }).textContent).toContain('Book a table');
    await userEvent.click(screen.getByRole('button', { name: /^Done/ }));
    expect(screen.queryByRole('list', { name: 'Done' })).toBeNull();
  });

  it('hands a row to the agent with a swipe right past the reach, and not with a short one', async () => {
    localStorage.clear();
    const { onHandOff, onOpen } = view();
    await userEvent.click(screen.getByRole('button', { name: /^Backlog/ }));
    const row = within(screen.getByRole('list', { name: 'Backlog' })).getByRole('listitem');
    swipe(row.querySelector('[data-open]') ?? row, 40);
    expect(onHandOff).not.toHaveBeenCalled();
    swipe(row.querySelector('[data-open]') ?? row, 160);
    expect(onHandOff).toHaveBeenCalledTimes(1);
    expect(onHandOff.mock.calls[0]?.[0]).toMatchObject({ id: '1' });
    // the release is no tap on the row
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('brings up what a Needs-you row asks on a swipe, and answers only on a tap there', async () => {
    localStorage.clear();
    const { onHandOff, onOpen, act } = view();
    const row = within(screen.getByRole('list', { name: 'Needs you' })).getByRole('listitem');
    swipe(row.querySelector('[data-open]') ?? row, 160);
    const sheet = await screen.findByRole('dialog', { name: 'Renew the passport' });
    expect(within(sheet).getByText('Needs you · The plan waits for your OK')).toBeTruthy();
    // the swipe itself decided nothing, nor handed it over or opened it
    expect(act).not.toHaveBeenCalled();
    expect(onHandOff).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    await userEvent.click(within(sheet).getByRole('button', { name: 'Approve the plan' }));
    expect(act).toHaveBeenCalledWith('decide', { issue: '3', yes: true, text: '' }, { quiet: false });
  });

  it('hands a row over from its Agent button too, and only rows not on an agent yet', async () => {
    localStorage.clear();
    const { onHandOff } = view();
    expect(screen.getAllByRole('button', { name: /^Hand “/ }).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Hand “Renew the passport” to Mine',
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Hand “Renew the passport” to Mine' }));
    expect(onHandOff.mock.calls[0]?.[0]).toMatchObject({ id: '3' });
  });

  it('offers no Agent action to someone without an agent', async () => {
    localStorage.clear();
    const { onHandOff } = view([]);
    expect(screen.queryByRole('button', { name: /^Hand “/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^Backlog/ }));
    const row = within(screen.getByRole('list', { name: 'Backlog' })).getByRole('listitem');
    swipe(row, 200);
    expect(onHandOff).not.toHaveBeenCalled();
  });

  it('opens an issue on a tap', async () => {
    localStorage.clear();
    const { onOpen } = view();
    await userEvent.click(screen.getByRole('button', { name: 'Find a venue' }));
    expect(onOpen).toHaveBeenCalledWith('2');
  });
});
