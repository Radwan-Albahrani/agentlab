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
    expect(screen.getByText(/^T3 said no · queued /)).toBeTruthy();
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

  it('says when each job was queued and links what it is for', () => {
    const queued = Date.now() - 22 * 60_000;
    mocks.page = page([
      job('a', 'delayed', {
        createdAt: queued,
        nextTryAt: Date.now() + 3_600_000,
        link: { label: 'T3 chat', href: 't3code://threads/env/t1' },
      }),
      job('b', 'waiting', { link: { label: 'ENG-12', href: '/docket/ENG-12' } }),
    ]);
    show();
    expect(screen.getByText(/^Set to start later · queued .+ · starts /)).toBeTruthy();
    expect(screen.queryByText(/just now/)).toBeNull();
    expect(screen.getByRole('link', { name: 'T3 chat' }).getAttribute('href')).toBe('t3code://threads/env/t1');
    expect(screen.getByRole('link', { name: 'ENG-12' }).getAttribute('href')).toBe('/docket/ENG-12');
  });

  it('names each schedule in words with how its last run went', () => {
    mocks.page = {
      ...page([]),
      schedules: [
        {
          queue: 'poll',
          name: 'every-pulls',
          title: 'Refresh the PR list from GitHub',
          job: 'scheduled',
          last: { at: Date.now() - 5 * 60_000, ok: false, reason: 'GitHub said no' },
          pattern: null,
          every: 120_000,
          tz: null,
          next: Date.now() + 60_000,
          paused: false,
          source: 'companion:leafy',
          sourceLabel: 'Leafy',
        },
      ],
    };
    show();
    expect(screen.getByText('Refresh the PR list from GitHub')).toBeTruthy();
    expect(screen.getByText(/Every 2 minutes · next .+ · last run failed 5 min ago: GitHub said no/)).toBeTruthy();
  });

  it('shows what an update was held back for, and its whole log a tap away', async () => {
    mocks.page = {
      ...page([]),
      held: [
        {
          name: 'npm:oxlint-tsgolint',
          version: '7.0.2009',
          check: 'verify',
          at: Date.now() - 3_600_000,
          rolledBack: false,
          error: 'Lint failed: apps/x.test.ts:12 void operator is useless here (no-meaningless-void-operator)',
          log: 'x typescript(no-meaningless-void-operator): void operator is useless here',
          retryAt: Date.now() + 3_600_000,
        },
      ],
    };
    show();
    expect(screen.getByRole('region', { name: 'Held back · 1' })).toBeTruthy();
    expect(screen.getByText(/^Lint failed: apps\/x.test.ts:12 .+ Tried again at the next dependency run/)).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Log' }));
    await expect(
      screen.findByText('x typescript(no-meaningless-void-operator): void operator is useless here'),
    ).resolves.toBeTruthy();
  });

  it('says calmly when nothing runs', () => {
    mocks.page = page([]);
    show();
    expect(screen.getByText('Nothing in the background')).toBeTruthy();
  });
});
