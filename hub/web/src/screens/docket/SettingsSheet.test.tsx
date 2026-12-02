import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Docket, DocketStatus } from '../../api/types';
import { FeedbackProvider } from '../../ui/feedback';
import {
  addStatus,
  linearStateFor,
  moveRole,
  movesTo,
  removeStatus,
  roleTargets,
  rowsOf,
  statusesBody,
  StatusesEditor,
  statusProblem,
} from './SettingsSheet';

const status = (id: string, name: string, type: DocketStatus['type'], role: DocketStatus['role'] = ''): DocketStatus => ({
  id,
  name,
  type,
  role,
  color: '#bec2c8',
  position: 0,
  linear: '',
  means: '',
  count: id === 'qa' ? 3 : 0,
  limit: null,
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
  it('accepts the defaults and names what the agent would refuse', () => {
    expect(statusProblem(rows)).toBe('');
    expect(statusProblem(rows.map((r) => (r.key === 'qa' ? { ...r, name: 'working' } : r)))).toBe(
      'Two statuses are called working.',
    );
    expect(statusProblem(rows.map((r) => (r.key === 'qa' ? { ...r, name: ' ' } : r)))).toBe('Every status needs a name.');
    expect(statusProblem(rows.map((r) => (r.key === 'ready' ? { ...r, role: '' } : r)))).toMatch(/Agent picks up here/);
    expect(statusProblem(rows.map((r) => (r.key === 'done' ? { ...r, role: 'working' } : r)))).toMatch(/completed status/);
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
    expect(moved.find((r) => r.key === 'working')?.role).toBe('');
    expect(statusProblem(moved)).toBe('');
    expect(moveRole(rows, 'working', 'done')).toBe(rows);
    expect(moveRole(rows, 'working', 'review')).toBe(rows);
  });

  it('says where a removed status issues go, and sends the whole list by type', () => {
    expect(movesTo(rows, 'qa')?.name).toBe('Working');
    const added = addStatus(rows, 'backlog', 'new-1');
    expect(added.map((r) => r.key).slice(0, 2)).toEqual(['backlog', 'new-1']);
    const body = statusesBody(added);
    expect(body.op).toBe('statuses');
    expect(body.statuses[1]).toEqual({ id: '', name: 'New status', type: 'backlog', color: '#bec2c8', role: '', linear: '' });
    expect(statusProblem(addStatus(added, 'started', 'new-2'))).toBe('');
  });

  it('maps a status to its own Linear state, else the first of its type', () => {
    const states = [
      { id: 's1', name: 'In Progress', type: 'started', color: '#f2c94c', position: 1 },
      { id: 's2', name: 'In Review', type: 'started', color: '#0f783c', position: 2 },
      { id: 't', name: 'Triage', type: 'triage', color: '#bec2c8', position: 0 },
    ];
    const by = (k: string) => rows.find((r) => r.key === k) ?? rows[0]!;
    expect(linearStateFor(by('working'), states)?.id).toBe('s1');
    expect(linearStateFor(by('review'), states)?.id).toBe('s2');
    expect(linearStateFor({ ...by('qa'), linear: 's2' }, states)?.id).toBe('s2');
    expect(linearStateFor(by('backlog'), states)?.id).toBe('t');
    expect(linearStateFor(by('done'), states)).toBeUndefined();
  });
});

describe('the statuses editor', () => {
  const setup = () => {
    const act = vi.fn<(body: Record<string, unknown>) => Promise<{ ok: boolean; message: string }>>(() =>
      Promise.resolve({ ok: true, message: 'Statuses saved.' }),
    );
    const d = { statuses: STATUSES, linear: { state: 'off', states: [] } } as unknown as Docket;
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
    const sent = act.mock.calls[0]?.[0] as ReturnType<typeof statusesBody>;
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
