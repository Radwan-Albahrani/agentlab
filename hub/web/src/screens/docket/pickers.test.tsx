import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Docket } from '../../api/types';
import { AssigneePicker, LabelPicker, PriorityPicker, StatusPicker } from './pickers';

const status = (id: string, type: string, role = '') => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  type,
  color: '#bec2c8',
  position: 0,
  role,
  linear: '',
  means: '',
  count: 0,
  limit: null,
});

const d = {
  agent: 'admin',
  statuses: [
    status('done', 'completed', 'done'),
    status('backlog', 'backlog', 'backlog'),
    status('working', 'started', 'working'),
  ],
  labels: [
    { name: 'api', color: '#4ea7fc' },
    { name: 'ui', color: '#f2994a' },
  ],
  people: [
    { id: 'owner', name: 'Radwan', handle: 'radwan', me: true },
    { id: 'p1', name: 'Sam Lee', handle: 'sam', me: false },
  ],
  personas: [
    {
      id: 'qa',
      name: 'QA',
      handle: 'qa',
      role: 'Tests it',
      prompt: '',
      model: 'default',
      tools: [],
      color: '#d97706',
      created: 0,
    },
  ],
  cards: [],
  estimates: [1, 2, 3, 5, 8],
  settings: { estimates: 'fibonacci' },
} as unknown as Docket;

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

  it('assigns a person, or the agent as a companion', async () => {
    const picked = vi.fn<(v: unknown) => void>();
    render(<AssigneePicker d={d} value={{ assignee: null, agent: false, persona: '' }} onChange={picked} />);
    await userEvent.click(screen.getByRole('button', { name: 'Assignee: no one' }));
    await userEvent.click(screen.getByRole('option', { name: /Sam Lee/ }));
    expect(picked).toHaveBeenLastCalledWith({ kind: 'person', person: { id: 'p1', name: 'Sam Lee' } });
    await userEvent.click(screen.getByRole('button', { name: 'Assignee: no one' }));
    await userEvent.click(screen.getByRole('option', { name: /as QA/ }));
    expect(picked).toHaveBeenLastCalledWith({ kind: 'agent', on: true, persona: 'qa' });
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
});
