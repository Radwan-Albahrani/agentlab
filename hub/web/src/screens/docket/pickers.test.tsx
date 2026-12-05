import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DocketBoard, DocketRole, DocketStatusType } from '../../api/types';
import { AssigneePicker, LabelPicker, PriorityPicker, StatusPicker } from './pickers';

const status = (id: string, type: DocketStatusType, role: DocketRole | null) => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  type,
  color: '#bec2c8',
  position: 0,
  role,
  linear: '',
  count: 0,
});

const me = { email: 'radwan@example.com', name: 'Radwan', handle: 'radwan' };
const sam = { email: 'sam@example.com', name: 'Sam Lee', handle: 'sam' };

const d: Pick<DocketBoard, 'statuses' | 'labels' | 'assignable' | 'me' | 'members'> = {
  statuses: [
    status('done', 'completed', 'done'),
    status('backlog', 'backlog', 'backlog'),
    status('working', 'started', 'working'),
  ],
  labels: [
    { name: 'api', color: '#4ea7fc' },
    { name: 'ui', color: '#f2994a' },
  ],
  members: [
    { ...me, role: 'owner' },
    { ...sam, role: 'member' },
  ],
  assignable: [
    { assignee: { kind: 'person', email: me.email }, name: 'Radwan', handle: 'radwan', owner: me.email },
    { assignee: { kind: 'agent', agent: 'admin' }, name: 'admin', handle: 'admin', owner: me.email },
    { assignee: { kind: 'agent', agent: 'admin', companion: 'qa' }, name: 'admin as QA', handle: 'qa', owner: me.email },
    { assignee: { kind: 'person', email: sam.email }, name: 'Sam Lee', handle: 'sam', owner: sam.email },
  ],
  me: { ...me, agents: ['admin'] },
};

describe('the pickers', () => {
  it('picks a status from the list, in Linear order, by click', async () => {
    const picked = vi.fn<(v: unknown) => void>();
    render(<StatusPicker d={d} value="backlog" onChange={picked} />);
    await userEvent.click(screen.getByRole('button', { name: 'Status: Backlog' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent.replace(/\d$/, ''))).toEqual([
      'Backlog, selected',
      'Working',
      'Done',
    ]);
    await userEvent.click(screen.getByRole('option', { name: /Working/ }));
    expect(picked).toHaveBeenCalledWith('working');
  });

  it('narrows priorities as one types and picks with Enter', async () => {
    const picked = vi.fn<(v: unknown) => void>();
    render(<PriorityPicker value={0} onChange={picked} />);
    await userEvent.click(screen.getByRole('button', { name: 'Priority: No priority' }));
    await userEvent.type(screen.getByRole('combobox', { name: 'Priority' }), 'urg{Enter}');
    expect(picked).toHaveBeenCalledWith(1);
  });

  it('assigns a teammate, or one of the viewer’s agents in a companion role', async () => {
    const picked = vi.fn<(v: unknown) => void>();
    render(<AssigneePicker d={d} value={null} onChange={picked} />);
    await userEvent.click(screen.getByRole('button', { name: 'Assignee: no one' }));
    await userEvent.click(screen.getByRole('option', { name: /Sam Lee/ }));
    expect(picked).toHaveBeenLastCalledWith({ kind: 'person', email: sam.email });
    await userEvent.click(screen.getByRole('button', { name: 'Assignee: no one' }));
    await userEvent.click(screen.getByRole('option', { name: /as QA/ }));
    expect(picked).toHaveBeenLastCalledWith({ kind: 'agent', agent: 'admin', companion: 'qa' });
  });

  it('puts the viewer and their agents first, then each teammate under their name', async () => {
    render(<AssigneePicker d={d} value={null} onChange={vi.fn<(v: unknown) => void>()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Assignee: no one' }));
    expect(screen.getByRole('group', { name: 'You and your agents' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Sam Lee' })).toBeTruthy();
  });

  it('toggles labels and creates one from what is typed', async () => {
    const picked = vi.fn<(v: unknown) => void>();
    render(<LabelPicker d={d} value={['api']} onChange={picked} />);
    await userEvent.click(screen.getByRole('button', { name: 'Labels: api' }));
    await userEvent.click(screen.getByRole('option', { name: /ui/ }));
    expect(picked).toHaveBeenLastCalledWith(['api', 'ui']);
    await userEvent.type(screen.getByRole('combobox', { name: 'Labels' }), 'docs');
    await userEvent.click(screen.getByRole('option', { name: /Create “docs”/ }));
    expect(picked).toHaveBeenLastCalledWith(['api', 'docs']);
  });

  it('picks with a number key until something is typed, and names its key', async () => {
    const picked = vi.fn<(v: unknown) => void>();
    render(<PriorityPicker value={0} onChange={picked} />);
    await userEvent.click(screen.getByRole('button', { name: 'Priority: No priority' }));
    expect(screen.getByRole('combobox', { name: 'Priority' }).getAttribute('placeholder')).toBe('Change priority…');
    await userEvent.type(screen.getByRole('combobox', { name: 'Priority' }), '2');
    expect(picked).toHaveBeenCalledWith(2);
    await userEvent.click(screen.getByRole('button', { name: /Priority:/ }));
    await userEvent.type(screen.getByRole('combobox', { name: 'Priority' }), 'u1');
    expect(picked).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('combobox', { name: 'Priority' })).toHaveProperty('value', 'u1');
  });

  it('shows a viewer the value with nothing to open', () => {
    render(<StatusPicker d={d} value="working" onChange={vi.fn<(v: unknown) => void>()} readOnly />);
    expect(screen.queryByRole('button', { name: /Status/ })).toBeNull();
    expect(screen.getByText('Working')).toBeTruthy();
  });
});
