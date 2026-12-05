import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TaskPage, TaskQuery } from '../../api/types';
import { TaskTable } from './Tasks';

const mocks = vi.hoisted(() => ({ asked: [] as TaskQuery[] }));
const page: TaskPage = {
  counts: {
    kind: { all: 900, task: 80, review: 800, errand: 20 },
    outcome: { any: 900, done: 880, failed: 15, working: 5 },
    who: [
      { name: '', count: 850 },
      { name: 'Ali', count: 10 },
      { name: 'Sara', count: 40 },
    ],
  },
  total: 900,
  page: 0,
  tasks: [],
};
vi.mock('../../api/queries', () => ({
  useCompanionTasks: (_name: string, f: TaskQuery) => {
    mocks.asked.push(f);
    return { data: page };
  },
}));

const settle = () =>
  act(
    () =>
      new Promise((resolve) => {
        setTimeout(resolve, 0);
      }),
  );

/** The sidebar layout (900px and up) or a phone's. */
function wide(on: boolean) {
  const was = globalThis.matchMedia;
  globalThis.matchMedia = (query: string) => Object.assign(was(query), { matches: on && query === '(min-width: 900px)' });
  onTestFinished(() => {
    globalThis.matchMedia = was;
  });
}

describe('TaskTable', () => {
  beforeEach(() => {
    mocks.asked.length = 0;
  });

  it('splits kind, a short segmented row, from outcome, a dropdown, with the counts the hub made of every task', async () => {
    wide(true);
    render(<TaskTable name="scout" now={0} />);
    const kinds = screen.getByRole('radiogroup', { name: 'Kind' });
    expect(
      within(kinds)
        .getAllByRole('radio')
        .map((r) => r.textContent),
    ).toEqual(['All900', 'Tasks80', 'Reviews800', 'Errands20']);
    const outcome = screen.getByRole('combobox', { name: 'Outcome' });
    expect(outcome.textContent).toBe('Any outcome · 900');
    expect(kinds.contains(outcome)).toBe(false);
    expect(screen.getByRole('combobox', { name: 'Asked by' }).textContent).toBe('Anyone · 900');
    expect(screen.getByText('1 / 75')).toBeTruthy(); // the pager pages all 900, 12 a page
    await userEvent.click(within(kinds).getByRole('radio', { name: /Reviews/ }));
    expect(mocks.asked.at(-1)).toEqual({ kind: 'review', outcome: 'any', who: '*', page: 0, limit: 12 });
  });

  it('offers the people the hub counted, you first, and asks for theirs', async () => {
    wide(true);
    const user = userEvent.setup();
    render(<TaskTable name="scout" now={0} />);
    screen.getByRole('combobox', { name: 'Asked by' }).focus();
    await user.keyboard('{ArrowDown}');
    await settle();
    const list = screen.getByRole('listbox');
    expect(
      within(list)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Anyone · 900', 'You · 850', 'Ali · 10', 'Sara · 40']);
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Enter}');
    await settle();
    expect(mocks.asked.at(-1)).toMatchObject({ who: '@Sara', page: 0 });
  });

  it('keeps a phone to one segmented row (the page tabs): the kind is a dropdown there', () => {
    wide(false);
    render(<TaskTable name="scout" now={0} />);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Kind' }).textContent).toBe('All kinds · 900');
    expect(screen.getByRole('combobox', { name: 'Outcome' })).toBeTruthy();
  });
});
