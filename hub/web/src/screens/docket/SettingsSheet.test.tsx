import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { DocketAct } from '../../api/docket';
import type { DocketBoard, DocketPipeline, DocketStatus } from '../../api/types';
import { FeedbackProvider } from '../../ui/feedback';
import type * as PersonasModule from './Personas';
import {
  addStatus,
  moveRole,
  movesTo,
  PRESETS,
  presetOf,
  presetSummary,
  removeStatus,
  roleTargets,
  rowsOf,
  SettingsSheet,
  statusesBody,
  StatusesEditor,
  statusProblem,
} from './SettingsSheet';

// the companions' editor reads its own data: here it stands in
vi.mock('./Personas', async (real) => ({
  ...(await real<typeof PersonasModule>()),
  Personas: () => <p>Companions editor</p>,
}));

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

describe('how much agents do on their own', () => {
  it('names each preset from its settings, and Custom when they match none', () => {
    expect(presetOf(PRESETS.careful)).toBe('careful');
    expect(presetOf(PRESETS.balanced)).toBe('balanced');
    expect(presetOf(PRESETS.handsoff)).toBe('handsoff');
    expect(presetOf({ start: 'auto', plans: 'risky', merge: 'ask', autoPickup: false })).toBe('balanced'); // the default
    // Balanced's three settings with pickup on are not Balanced: pickup is part of every preset
    expect(presetOf({ start: 'auto', plans: 'risky', merge: 'ask', autoPickup: true })).toBe('custom');
    expect(presetOf({ start: 'auto', plans: 'always', merge: 'ask', autoPickup: false })).toBe('custom');
    expect(presetOf({ start: 'ask', plans: 'never', merge: 'never', autoPickup: false })).toBe('custom');
  });

  it('gives each preset its four settings, and says them in one line', () => {
    expect(PRESETS.careful).toEqual({ start: 'ask', plans: 'always', merge: 'ask', autoPickup: false });
    expect(PRESETS.balanced).toEqual({ start: 'auto', plans: 'risky', merge: 'ask', autoPickup: false });
    expect(PRESETS.handsoff).toEqual({ start: 'auto', plans: 'never', merge: 'low_risk', autoPickup: true });
    expect(presetSummary(PRESETS.balanced)).toBe('Agents start on their own, ask about risky plans and merge after your OK.');
    expect(presetSummary({ start: 'auto', plans: 'risky', merge: 'ask', autoPickup: true })).toBe(
      'Custom: agents take Ready issues by themselves, start on their own, ask about risky plans and merge after your OK.',
    );
  });
});

describe('the settings sheet', () => {
  const pipeline: DocketPipeline = {
    on: true,
    start: 'auto',
    plans: 'risky',
    merge: 'ask',
    rounds: 3,
    wip: 1,
    repo: 'acme/app',
    agent: '',
    autoPickup: false,
  };
  const setup = (
    p: Partial<DocketPipeline> = {},
    role: DocketBoard['board']['role'] = 'owner',
    over: Partial<DocketBoard> = {},
  ) => {
    const act = vi.fn<DocketAct>(() => Promise.resolve({ message: 'Saved.', issue: null }));
    const d = {
      board: {
        id: 'b1',
        key: 'ENG',
        name: 'Engineering',
        kind: 'team',
        role,
        description: '',
        estimates: 'off',
        pipeline: { ...pipeline, ...p },
        linear: { state: 'off', team: '', label: '', comments: false, note: '', at: 0, states: [], teams: [] },
      },
      statuses: STATUSES,
      labels: [],
      projects: [{ id: 'p1', name: 'Web', repo: 'acme/web' }],
      members: [{ email: 'a@x', name: 'Admin', handle: 'admin', role: 'owner' }],
      invites: [],
      grants: [],
      people: [],
      issues: [],
      me: { email: 'a@x', name: 'Admin', handle: 'admin', agents: ['admin'] },
      repos: [],
      repoFolder: '',
      ...over,
    } as unknown as DocketBoard;
    render(
      <FeedbackProvider>
        <MemoryRouter>
          <SettingsSheet d={d} open onClose={() => undefined} act={act} />
        </MemoryRouter>
      </FeedbackProvider>,
    );
    return act;
  };

  it('lists three sections on a phone and pushes each as a page, with a way back', async () => {
    setup();
    const list = screen.getByRole('list', { name: 'Settings' });
    expect(
      within(list)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([
      expect.stringMatching(/^Board/),
      expect.stringMatching(/^Agents.*Balanced/),
      expect.stringMatching(/^Linear.*Off/),
    ]);
    await userEvent.click(within(list).getByRole('button', { name: /^Board/ }));
    expect(screen.getByRole('textbox', { name: 'Board name' })).toBeTruthy();
    // Customize opens its pages; Statuses is one of them
    await userEvent.click(screen.getByRole('button', { name: 'Customize' }));
    await userEvent.click(screen.getByRole('button', { name: /^Statuses/ }));
    expect(screen.getByRole('textbox', { name: 'Name of Ready' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Board' }));
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('list', { name: 'Settings' })).toBeTruthy();
  });

  it('asks one question for the pipeline, applies a preset whole, and keeps each setting in Fine-tune', async () => {
    const act = setup();
    await userEvent.click(screen.getByRole('button', { name: /^Agents/ }));
    const question = screen.getByRole('radiogroup', { name: 'How much do agents do on their own?' });
    expect(within(question).getByRole('radio', { name: 'Balanced' }).getAttribute('aria-checked')).toBe('true');
    await userEvent.click(within(question).getByRole('radio', { name: 'Hands-off' }));
    expect(act).toHaveBeenCalledWith('set-pipeline', { board: 'b1', pipeline: { ...PRESETS.handsoff, autoPickup: true } });
    expect(screen.queryByRole('radiogroup', { name: 'Merging' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Fine-tune' }));
    expect(screen.getByRole('radiogroup', { name: 'Merging' })).toBeTruthy();
    expect(screen.getByText('Companions editor')).toBeTruthy();
  });

  it('shows Custom when the settings match no preset: no answer is picked', async () => {
    setup({ plans: 'always' });
    await userEvent.click(screen.getByRole('button', { name: /^Agents.*Custom/ }));
    const question = screen.getByRole('radiogroup', { name: 'How much do agents do on their own?' });
    expect(
      within(question)
        .getAllByRole('radio')
        .map((r) => r.getAttribute('aria-checked')),
    ).toEqual(['false', 'false', 'false']);
    expect(screen.getByText(/^Custom: agents start on their own, ask about every plan/)).toBeTruthy();
  });

  it('gives someone not an owner their handle, the people and their companions, never Linear', async () => {
    setup({}, 'member');
    const list = screen.getByRole('list', { name: 'Settings' });
    expect(within(list).queryByRole('button', { name: /^Linear/ })).toBeNull();
    await userEvent.click(within(list).getByRole('button', { name: /^Board/ }));
    expect(screen.queryByRole('textbox', { name: 'Board name' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Your handle' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Customize' })).toBeNull();
  });

  const REPOS = [
    { agent: 'admin', folder: 'netzero-platform', github: 'netzerosa/platform' },
    { agent: 'admin', folder: 'notes', github: '' },
  ];

  it('offers the agent’s workspace repositories by folder, or Automatic, and stores the folder', async () => {
    const act = setup({ repo: 'netzerosa/platform' }, 'owner', { repos: REPOS, repoFolder: 'netzero-platform' });
    await userEvent.click(within(screen.getByRole('list', { name: 'Settings' })).getByRole('button', { name: /^Board/ }));
    await userEvent.click(screen.getByRole('button', { name: 'netzero-platform' }));
    const options = screen.getAllByRole('menuitemradio');
    expect(options.map((o) => [o.textContent, o.getAttribute('aria-checked')])).toEqual([
      ["Automatic: the agent picksFrom the issue's files and links, the board's earlier runs, or its name", 'false'],
      ['netzero-platformnetzerosa/platform', 'true'],
      ['notes', 'false'],
    ]);
    expect(screen.queryByText(/is not in your agent/)).toBeNull();
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'notes' }));
    expect(act).toHaveBeenCalledWith('set-pipeline', { board: 'b1', pipeline: { repo: 'notes' } });
  });

  it('warns of a repository that is in no workspace, and Automatic clears it', async () => {
    const act = setup({ repo: 'acme/app' }, 'owner', { repos: REPOS, repoFolder: '' });
    await userEvent.click(within(screen.getByRole('list', { name: 'Settings' })).getByRole('button', { name: /^Board/ }));
    expect(screen.getByText(/is not in your agent/).textContent).toBe(
      'acme/app is not in your agent’s workspace: runs fail until it is cloned there. Pick one, or Automatic.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'acme/app' }));
    expect(screen.getByRole('menuitemradio', { name: /^acme\/app/ }).textContent).toBe('acme/appNot in the workspace');
    await userEvent.click(screen.getByRole('menuitemradio', { name: /^Automatic/ }));
    expect(act).toHaveBeenCalledWith('set-pipeline', { board: 'b1', pipeline: { repo: '' } });
  });
});
