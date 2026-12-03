import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DocketAct } from '../../api/docket';
import type { DocketBoard, DocketStatus } from '../../api/types';
import { FeedbackProvider } from '../../ui/feedback';
import {
  addStatus,
  moveRole,
  movesTo,
  removeStatus,
  roleTargets,
  rowsOf,
  statusesBody,
  StatusesEditor,
  statusProblem,
} from './SettingsSheet';

const status = (
  id: string,
  name: string,
  type: DocketStatus['type'],
  role: DocketStatus['role'] = null,
): DocketStatus & { count: number } => ({
  id,
  name,
  type,
  role,
  color: '#bec2c8',
  position: 0,
  linear: '',
  count: id === 'qa' ? 3 : 0,
});

const STATUSES = [
  status('backlog', 'Backlog', 'backlog', 'backlog'),
  status('ready', 'Ready', 'unstarted', 'ready'),
  status('working', 'Working', 'started', 'working'),
  status('qa', 'QA', 'started'),
  status('review', 'Review', 'started', 'review'),
  status('done', 'Done', 'completed', 'done'),
  status('canceled', 'Canceled', 'canceled', 'canceled'),
];
const rows = rowsOf(STATUSES);

describe('the statuses rules', () => {
  it('accepts the defaults and names what Docket would refuse', () => {
    expect(statusProblem(rows)).toBe('');
    expect(statusProblem(rows.map((r) => (r.key === 'qa' ? { ...r, name: 'working' } : r)))).toBe(
      'Two statuses are called working.',
    );
    expect(statusProblem(rows.map((r) => (r.key === 'qa' ? { ...r, name: ' ' } : r)))).toBe('Every status needs a name.');
    expect(statusProblem(rows.map((r) => (r.key === 'ready' ? { ...r, role: null } : r)))).toMatch(/Agents start here/);
    expect(statusProblem(rows.map((r) => (r.key === 'done' ? { ...r, role: 'working' as const } : r)))).toMatch(
      /completed status/,
    );
  });

  it('never deletes a status with a role', () => {
    expect(removeStatus(rows, 'working')).toBe(rows);
    expect(removeStatus(rows, 'qa').map((r) => r.key)).not.toContain('qa');
  });

  it('moves a role only to a free status of its type', () => {
    expect(roleTargets(rows, 'working').map((r) => r.key)).toEqual(['working', 'qa']);
    expect(roleTargets(rows, 'qa')).toEqual([]);
    const moved = moveRole(rows, 'working', 'qa');
    expect(moved.find((r) => r.key === 'qa')?.role).toBe('working');
    expect(moved.find((r) => r.key === 'working')?.role).toBeNull();
    expect(statusProblem(moved)).toBe('');
    expect(moveRole(rows, 'working', 'done')).toBe(rows);
    expect(moveRole(rows, 'working', 'review')).toBe(rows);
  });

  it('says where a removed status issues go, and sends the whole list by type', () => {
    expect(movesTo(rows, 'qa')?.name).toBe('Working');
    const added = addStatus(rows, 'backlog', 'new-1');
    expect(added.map((r) => r.key).slice(0, 2)).toEqual(['backlog', 'new-1']);
    const body = statusesBody('b1', added);
    expect(body.board).toBe('b1');
    expect(body.statuses[0]).toMatchObject({ id: 'backlog' });
    // a new status has no id yet: Docket makes one
    expect(body.statuses[1]).not.toHaveProperty('id');
    expect(body.statuses[1]).toMatchObject({ name: 'New status', type: 'backlog', role: null, linear: '' });
    expect(statusProblem(addStatus(added, 'started', 'new-2'))).toBe('');
  });
});

describe('the statuses editor', () => {
  const setup = () => {
    const act = vi.fn<DocketAct>(() => Promise.resolve({ message: 'Statuses saved.', issue: null }));
    const d = {
      board: { id: 'b1', linear: { state: 'off', states: [], teams: [] } },
      statuses: STATUSES,
    } as unknown as DocketBoard;
    render(
      <FeedbackProvider>
        <StatusesEditor d={d} act={act} />
      </FeedbackProvider>,
    );
    return act;
  };

  it('holds delete on a status with a role, and saves a deletion after the confirm', async () => {
    const act = setup();
    // stays focusable (aria-disabled) so its hint can say why
    expect(screen.getByRole('button', { name: 'Delete Working' }).getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(screen.getByRole('button', { name: 'Delete QA' }));
    const ask = await screen.findByRole('alertdialog');
    expect(ask.textContent).toContain('Its 3 issues move to Working');
    await userEvent.click(within(ask).getByRole('button', { name: 'Delete' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Save statuses' }));
    expect(act.mock.calls[0]?.[0]).toBe('set-statuses');
    const sent = act.mock.calls[0]?.[1] as ReturnType<typeof statusesBody>;
    expect(sent.statuses.map((s) => s.id)).toEqual(['backlog', 'ready', 'working', 'review', 'done', 'canceled']);
  });

  it('shows the problem inline and holds the save', async () => {
    setup();
    const name = screen.getByRole('textbox', { name: 'Name of QA' });
    await userEvent.clear(name);
    await userEvent.type(name, 'Review');
    expect(screen.getByText('Two statuses are called Review.').getAttribute('role')).toBe('alert');
    expect(screen.getByRole('button', { name: 'Save statuses' }).hasAttribute('disabled')).toBe(true);
  });
});
