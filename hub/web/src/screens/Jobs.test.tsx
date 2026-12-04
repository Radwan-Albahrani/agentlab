import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { HubJob, JobsPage } from '../api/types';
import { Jobs } from './Jobs';

const mocks = vi.hoisted(() => ({
  posted: [] as [string, Record<string, unknown>, unknown][],
  page: null as JobsPage | null,
}));
vi.mock('../api/useAct', () => ({
  useAct: () => (url: string, body: Record<string, unknown>, opts: unknown) => {
    mocks.posted.push([url, body, opts]);
    return Promise.resolve(true);
  },
}));
vi.mock('../api/queries', () => ({
  useJobs: () => ({ data: mocks.page }),
  useJob: () => ({ data: undefined }),
}));

function job(id: string, state: HubJob['state'], extra: Partial<HubJob> = {}): HubJob {
  return {
    queue: 'agent',
    id,
    name: 'review',
    title: `Review ${id}`,
    state,
    attempt: 0,
    attempts: 8,
    nextTryAt: null,
    failedReason: null,
    createdAt: Date.now() - 60_000,
    finishedAt: null,
    source: 'agent:sara',
    sourceLabel: 'sara',
    kind: 'agent',
    agent: 'sara',
    owned: true,
    ...extra,
  };
}

function page(jobs: HubJob[]): JobsPage {
  return {
    sources: [{ key: 'agent:sara', label: 'sara', kind: 'agent', agent: 'sara', owned: true, reachable: true }],
    jobs,
    queues: [],
    schedules: [],
  };
}

const show = () =>
  render(
    <MemoryRouter>
      <Jobs />
    </MemoryRouter>,
  );

beforeEach(() => {
  mocks.posted = [];
});

describe('Jobs', () => {
  it('groups the jobs, says why one waits, and cancels with a confirm', async () => {
    mocks.page = page([
      job('a', 'active'),
      job('b', 'delayed', { why: 'the usage limit', nextTryAt: Date.now() + 3_600_000 }),
      job('c', 'failed', { failedReason: 'T3 said no' }),
    ]);
    show();
    expect(screen.getByRole('region', { name: 'Running · 1' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Delayed · 1' })).toBeTruthy();
    expect(screen.getByText(/^Waiting for the usage limit · until/)).toBeTruthy();
    expect(screen.getByText('T3 said no')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.posted[0]?.[0]).toBe('/api/jobs/act');
    expect(mocks.posted[0]?.[1]).toEqual({ source: 'agent:sara', queue: 'agent', id: 'a', action: 'cancel' });
    expect(mocks.posted[0]?.[2]).toMatchObject({ confirm: { action: 'Cancel job', keep: 'Keep', danger: true } });
  });

  it('picks jobs and acts on them together', async () => {
    mocks.page = page([job('a', 'waiting'), job('b', 'waiting')]);
    show();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Select' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Review a' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Review b' }));
    expect(screen.getByRole('toolbar', { name: 'Selected jobs' }).textContent).toContain('2');
    await user.click(screen.getByRole('button', { name: 'Pause' }));
    expect(mocks.posted).toEqual([
      [
        '/api/jobs/bulk',
        {
          action: 'pause',
          jobs: [
            { source: 'agent:sara', queue: 'agent', id: 'a' },
            { source: 'agent:sara', queue: 'agent', id: 'b' },
          ],
        },
        {},
      ],
    ]);
  });

  it('shows another person’s job as status only, without controls', () => {
    mocks.page = page([job('x', 'failed', { owned: false, title: 'Review', failedReason: 'Failed' })]);
    show();
    expect(screen.getByText(/status only/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull();
  });

  it('says calmly when nothing runs', () => {
    mocks.page = page([]);
    show();
    expect(screen.getByText('Nothing in the background')).toBeTruthy();
  });
});
