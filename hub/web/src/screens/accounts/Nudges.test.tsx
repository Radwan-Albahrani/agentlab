import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { Nudge } from '../../api/types';
import { Nudges } from './Nudges';

const mocks = vi.hoisted(() => ({
  nudges: [] as Nudge[],
  asked: [] as unknown[],
  undos: [] as { msg: string; undo: () => Promise<string> }[],
}));
vi.mock('../../api/queries', () => ({
  useNudges: () => ({ data: { nudges: mocks.nudges } }),
  useRestoreNudge: (agent: string) => (run: string) => {
    mocks.asked.push(['restore', agent, run]);
    return Promise.resolve('Scheduled again.');
  },
}));
vi.mock('../../api/useAct', () => ({
  useAct: () => (url: string, body: unknown, opts: unknown) => {
    mocks.asked.push([url, body, opts]);
    return Promise.resolve(true);
  },
}));
vi.mock('../../lib/feedback', () => ({
  useFeedback: () => ({
    toast: () => undefined,
    confirm: () => Promise.resolve(true),
    undoable: (msg: string, _until: number, undo: () => Promise<string>) => mocks.undos.push({ msg, undo }),
  }),
}));

const NOW = Date.now() / 1000;
const nudge = (run: string, state: Nudge['state'], over: Partial<Nudge> = {}): Nudge => ({
  run,
  thread: `t-${run}`,
  title: `Chat ${run}`,
  stopped: NOW - 3600,
  resets_at: NOW + 600,
  due: NOW + 660,
  state,
  at: NOW - 60,
  tries: 0,
  note: '',
  by: 'schedule',
  link: '',
  ...over,
});

function show(nudges: Nudge[]) {
  mocks.nudges = nudges;
  mocks.asked = [];
  mocks.undos = [];
  render(
    <MemoryRouter>
      <Nudges agent="admin" />
    </MemoryRouter>,
  );
}

describe('Nudges', () => {
  it("cancels an open nudge at once with Don't continue, and Undo schedules it again", async () => {
    const user = userEvent.setup();
    show([nudge('r1', 'scheduled'), nudge('r2', 'failed', { tries: 1, note: 'busy' })]);
    expect(screen.getAllByRole('button', { name: "Don't continue" })).toHaveLength(2);
    const [first] = screen.getAllByRole('button', { name: "Don't continue" });
    if (first) await user.click(first);
    expect(mocks.asked).toEqual([['/api/agents/admin/nudges/cancel', { run: 'r1' }, { quiet: true }]]);
    expect(mocks.undos.map((u) => u.msg)).toEqual(['Won\'t continue "Chat r1".']);
    await expect(mocks.undos[0]?.undo()).resolves.toBe('Scheduled again.');
    expect(mocks.asked.at(-1)).toEqual(['restore', 'admin', 'r1']);
  });

  it('shows a cancelled nudge and a settled chat in the past, with no actions', async () => {
    const user = userEvent.setup();
    show([
      nudge('r1', 'scheduled'),
      nudge('r2', 'cancelled'),
      nudge('r3', 'dropped', { note: 'settled: archived' }),
      nudge('r4', 'dropped', { note: 'started again before it was due' }),
    ]);
    expect(screen.queryByText('Chat r2')).toBeNull(); // the past folds away
    await user.click(screen.getByRole('button', { name: 'Show past 3' }));
    expect(screen.getByText(/You cancelled it/)).toBeTruthy();
    expect(screen.getByText('Cancelled')).toBeTruthy();
    expect(screen.getByText(/left alone: archived/)).toBeTruthy();
    expect(screen.getByText('Settled')).toBeTruthy();
    expect(screen.getByText('Started again')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: "Don't continue" })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Nudge now' })).toHaveLength(1);
  });
});
