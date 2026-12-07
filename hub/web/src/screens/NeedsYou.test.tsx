import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ApiProvider } from '../api/provider';
import type { Decisions } from '../api/actions';
import type { NeedItem, Overview } from '@agentlab/contracts/hub';
import { AskProvider } from '../ds';
import { ShellContext } from '../shell/context';
import NeedsYou from './NeedsYou';

const need = (over: Partial<NeedItem>): NeedItem => ({
  tone: 'warn',
  icon: 'alert',
  title: '',
  detail: '',
  actions: [],
  count: 1,
  ...over,
});

const docketWaiting = need({
  title: '2 Docket issues wait on you',
  detail: 'A plan, a merge, an issue to start or a question from your agent.',
  count: 2,
  to: '/docket',
});

const stopped = need({
  title: 'ENG-6250 stopped after its plan was approved',
  detail: 'Its chat still holds the approved plan: Resume goes back to work, Dismiss leaves it as it is.',
  actions: [
    {
      type: 'post',
      label: 'Resume · back to work',
      url: '/api/docket/resume',
      body: { issue: 'ENG-6250' },
      primary: true,
    },
    { type: 'post', label: 'Dismiss', url: '/api/docket/dismiss-resume', body: { issue: 'ENG-6250' } },
  ],
  to: '/docket/ENG-6250',
});

const decisions = { stateOf: () => 'idle' } as unknown as Decisions;
const posted: { path: string; body: unknown }[] = [];

function show(needs: NeedItem[]) {
  const overview: Overview = { needs, snoozed: {} };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const path = new URL(url, 'http://hub.example.com').pathname;
      if (init?.method === 'POST') {
        posted.push({ path, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
        return Promise.resolve(Response.json({ message: 'Resumed: back to work, in the chat that holds its plan.' }));
      }
      const answers: Record<string, unknown> = { '/api/overview': overview, '/api/nav': { attention: 0, agents: [] } };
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
            decisions,
            sheetUp: () => undefined,
            pageFoot: () => undefined,
          }}
        >
          <MemoryRouter>
            <NeedsYou />
          </MemoryRouter>
        </ShellContext.Provider>
      </AskProvider>
    </ApiProvider>,
  );
}

afterEach(() => {
  posted.length = 0;
});

describe('Needs you', () => {
  it('says all caught up only when nothing waits', async () => {
    show([]);
    await expect(screen.findByText('All caught up')).resolves.toBeTruthy();
  });

  it('never says all caught up while a Docket plan or question waits on its owner', async () => {
    show([docketWaiting]);
    await expect(screen.findByText('2 Docket issues wait on you')).resolves.toBeTruthy();
    expect(screen.queryByText('All caught up')).toBeNull();
    expect(screen.queryByText("You're all caught up")).toBeNull();
  });

  it('never says all caught up while a failed or stopped run can be resumed', async () => {
    show([stopped]);
    await expect(screen.findByText('ENG-6250 stopped after its plan was approved')).resolves.toBeTruthy();
    expect(screen.queryByText('All caught up')).toBeNull();
    expect(screen.queryByText("You're all caught up")).toBeNull();
  });

  it('a stopped run is one line with Resume and Dismiss, which act on its issue', async () => {
    show([stopped]);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume · back to work' }));
    await waitFor(() => {
      expect(posted).toEqual([{ path: '/api/docket/resume', body: { issue: 'ENG-6250' } }]);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => {
      expect(posted.at(-1)).toEqual({ path: '/api/docket/dismiss-resume', body: { issue: 'ENG-6250' } });
    });
  });
});
