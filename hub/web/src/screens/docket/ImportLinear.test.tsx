import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ApiError } from '../../api/client';
import type * as ClientModule from '../../api/client';
import type { DocketBoardKind, DocketImported, DocketLinearTeam, JobView } from '../../api/types';
import { FeedbackProvider } from '../../ui/feedback';
import { ImportLinear, importLine } from './ImportLinear';

const mocks = vi.hoisted(() => ({
  teams: vi.fn<(key: string) => Promise<{ teams: DocketLinearTeam[] }>>(),
  importBoard: vi.fn<(body: { key: string; team: string; kind: DocketBoardKind; name: string }) => Promise<DocketImported>>(),
  job: null as JobView | null,
  closed: [] as (string | undefined)[],
}));
vi.mock('../../api/client', async (real) => ({
  ...(await real<typeof ClientModule>()),
  api: { docketLinearTeams: mocks.teams, docketLinearImport: mocks.importBoard },
}));
// the job as Docket would answer it each time the sheet reads it again
vi.mock('../../api/docket', () => ({
  useDocketImport: () => {
    const [, read] = useState(0);
    useEffect(() => {
      const every = setInterval(() => {
        read((n) => n + 1);
      }, 50);
      return () => {
        clearInterval(every);
      };
    }, []);
    return { data: mocks.job ? { job: mocks.job } : undefined };
  },
}));

const TEAMS = [
  { id: 't-prod', key: 'PROD', name: 'Product', issues: 340 },
  { id: 't-web', key: 'WEB', name: 'Website', issues: 1 },
];
const job = (state: JobView['state'], progress: JobView['progress'] = null, failedReason: string | null = null): JobView => ({
  queue: 'docket',
  id: 'import-b1',
  name: 'linear-import',
  title: 'Import a board from Linear',
  state,
  attempt: 0,
  attempts: 3,
  nextTryAt: null,
  failedReason,
  progress,
  createdAt: 1,
  finishedAt: null,
});

const show = () =>
  render(
    <FeedbackProvider>
      <MemoryRouter initialEntries={['/docket?import=linear']}>
        <Routes>
          <Route
            path="/docket"
            element={
              <ImportLinear
                onClose={(board) => {
                  mocks.closed.push(board);
                }}
              />
            }
          />
          <Route path="/docket/:board" element={<p>On the board</p>} />
        </Routes>
      </MemoryRouter>
    </FeedbackProvider>,
  );

beforeEach(() => {
  mocks.teams.mockReset();
  mocks.importBoard.mockReset();
  mocks.job = null;
  mocks.closed = [];
});

describe('importing from Linear', () => {
  it('checks the key, picks a team, names the board after it, and follows the import onto the board', async () => {
    const user = userEvent.setup();
    mocks.teams.mockResolvedValue({ teams: TEAMS });
    mocks.importBoard.mockResolvedValue({ message: 'Made PROD.', board: 'PROD', job: 'import-b1' });
    mocks.job = job('active', { done: 120, total: 340 });
    show();
    const link = screen.getByRole('link', { name: /Make a key in Linear’s settings/ });
    expect(link.getAttribute('href')).toBe('https://linear.app/settings/account/security');
    const go = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' });
    expect(go().disabled).toBe(true);
    await user.type(screen.getByLabelText('Linear API key'), ' lin_api_abc ');
    await user.click(go());
    expect(mocks.teams).toHaveBeenCalledWith('lin_api_abc');

    expect(screen.getByRole('radio', { name: /Product/ }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('PROD · 340 issues')).toBeTruthy();
    expect(screen.getByText('WEB · 1 issue')).toBeTruthy();
    const name = () => screen.getByLabelText<HTMLInputElement>('Board name').value;
    await user.click(screen.getByRole('radio', { name: /Website/ }));
    await user.click(go());
    expect(name()).toBe('Website');
    // back to another team: the name follows it, as nobody wrote their own
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('radio', { name: /Product/ }));
    await user.click(go());
    expect(name()).toBe('Product');
    await user.click(screen.getByRole('radio', { name: 'Private' }));
    await user.click(screen.getByRole('button', { name: 'Import 340 issues' }));
    expect(mocks.importBoard).toHaveBeenCalledWith({ key: 'lin_api_abc', team: 't-prod', kind: 'private', name: 'Product' });

    await expect(screen.findByText('Importing 120 of 340 issues')).resolves.toBeTruthy();
    expect(screen.queryByLabelText('Linear API key')).toBeNull();
    mocks.job = job('completed', { done: 340, total: 340 });
    await expect(screen.findByText('On the board', {}, { timeout: 3000 })).resolves.toBeTruthy();
  });

  it('says what is wrong in plain words and stays on the step', async () => {
    const user = userEvent.setup();
    mocks.teams.mockRejectedValue(new ApiError('Linear did not accept that key. Copy a personal API key again.', 400));
    show();
    await user.type(screen.getByLabelText('Linear API key'), 'lin_api_bad{Enter}');
    await expect(screen.findByText(/Linear did not accept that key\./)).resolves.toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Linear API key').value).toBe('lin_api_bad');
  });

  it('an import that stopped says why, and the board opens from it', async () => {
    const user = userEvent.setup();
    mocks.teams.mockResolvedValue({ teams: TEAMS });
    mocks.importBoard.mockResolvedValue({ message: 'Made PROD.', board: 'PROD', job: 'import-b1' });
    mocks.job = job('failed', { done: 3, total: 340 }, 'Linear is not answering right now.');
    show();
    await user.type(screen.getByLabelText('Linear API key'), 'lin_api_abc{Enter}');
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(screen.getByRole('button', { name: 'Import 340 issues' }));
    await expect(screen.findByText('Linear is not answering right now.')).resolves.toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Open PROD' }));
    expect(mocks.closed).toEqual(['PROD']);
  });
});

describe('the import in words', () => {
  it('starts, fetches, counts and ends', () => {
    expect(importLine(undefined)).toBe('Starting the import…');
    expect(importLine(job('active'))).toBe('Fetching the team’s issues from Linear…');
    expect(importLine(job('active', { done: 0, total: 0 }))).toBe('Fetching the team’s issues from Linear…');
    expect(importLine(job('active', { done: 1200, total: 3400 }))).toBe('Importing 1,200 of 3,400 issues');
    expect(importLine(job('completed', { done: 1, total: 1 }))).toBe('Imported 1 issue.');
  });
});
