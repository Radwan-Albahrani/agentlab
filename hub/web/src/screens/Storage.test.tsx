import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ApiProvider } from '../api/provider';
import type { Decisions } from '../api/actions';
import type { Storage as Data } from '@agentlab/contracts/hub-system';
import { AskProvider } from '../ds';
import { ShellContext } from '../shell/context';
import Storage from './Storage';

const GB = 2 ** 30;
type Budget = NonNullable<Data['budget']>;

const budget = (used: number, level: Budget['level'], buildCache = 2): Budget => ({
  at: Date.now() / 1000 - 60,
  budget: 100 * GB,
  used: used * GB,
  pct: used,
  level,
  parts: [
    { key: 'pool', label: 'Agents', bytes: (used - buildCache) * GB, cap: 90 * GB, inPool: true },
    { key: 'backups', label: 'Backups', bytes: 0, cap: 3 * GB, inPool: true },
    { key: 'build-cache', label: 'Build cache', bytes: buildCache * GB, cap: 4 * GB, inPool: false },
  ],
});

function show(over: Partial<Data>) {
  const data: Data = { reported: true, mode: 'shared', manage: true, people: [], events: [], ...over };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const path = new URL(url, 'http://hub.example.com').pathname;
      const answers: Record<string, unknown> = { '/api/storage': data, '/api/nav': { attention: 0, agents: [] } };
      const body = answers[path];
      return Promise.resolve(body === undefined ? Response.json({}, { status: 404 }) : Response.json(body));
    }),
  );
  render(
    <ApiProvider>
      <AskProvider>
        <ShellContext.Provider
          value={{
            openPalette: () => undefined,
            newIssue: () => undefined,
            decisions: { stateOf: () => 'idle' } as unknown as Decisions,
            sheetUp: () => undefined,
            pageFoot: () => undefined,
          }}
        >
          <MemoryRouter>
            <Storage />
          </MemoryRouter>
        </ShellContext.Provider>
      </AskProvider>
    </ApiProvider>,
  );
}

test('the disk budget: one number, a meter, and every part against its cap', async () => {
  show({ budget: budget(71, 'ok'), pool: { size: 100 * GB, used: 50 * GB, avail: 50 * GB } });
  await expect(screen.findByText('71 GB of 100 GB used · 71%')).resolves.toBeTruthy(); // the headline
  expect(screen.getByText('71 GB of 100 GB used')).toBeTruthy();
  expect(screen.queryByText('Agents pool')).toBeNull(); // no second, contradicting total
  expect(screen.queryByText(/% used · .* free/)).toBeNull();
  expect(screen.getByText('29 GB left')).toBeTruthy();
  expect(screen.getByRole('meter', { name: 'Budget used' }).getAttribute('aria-valuenow')).toBe('71');
  const pool = screen.getByText('Agents').closest('ul') as HTMLElement;
  expect(within(pool).getByText('Backups')).toBeTruthy();
  expect(within(pool).queryByText('Build cache')).toBeNull();
  expect(screen.getByText('Outside the pool, counted against it')).toBeTruthy();
  expect(screen.getAllByText(/^Cap /)).toHaveLength(3);
  expect(screen.queryByText(/Over cap/)).toBeNull();
});

test('past 95% it says new work is paused, and flags a part over its cap', async () => {
  show({ budget: budget(96, 'block', 6) });
  await expect(screen.findByText('Full: new work paused')).resolves.toBeTruthy();
  expect(screen.getByText(/^New builds and heavy jobs are paused until space is freed\./)).toBeTruthy();
  expect(screen.getByText('Over cap of 4 GB')).toBeTruthy();
});

test('before the first measurement it says it is measuring', async () => {
  show({ pool: { size: 100 * GB, used: 50 * GB, avail: 50 * GB } });
  await expect(screen.findByText('Every few minutes')).resolves.toBeTruthy();
  expect(screen.queryByText('Agents pool')).toBeNull(); // the budget is the one number, even before it is measured
  expect(screen.queryByRole('meter')).toBeNull();
});

test('only those who manage storage see the budget', async () => {
  show({ manage: false, budget: budget(71, 'ok') });
  await expect(screen.findByText('Where the space goes')).resolves.toBeTruthy();
  expect(screen.queryByText('Disk budget')).toBeNull();
});
