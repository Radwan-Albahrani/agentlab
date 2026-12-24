import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { usePresentingSwitch } from '@/features/display';
import { ApiProvider } from '@/shared/api/provider';

const posted: string[] = [];

function Title() {
  return (
    <button type="button" onClick={usePresentingSwitch()}>
      Needs you
    </button>
  );
}

function show() {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posted.push(new URL(url, 'http://hub.example.com').pathname);
      return Promise.resolve(Response.json({ attention: 0, agents: [], display: true }));
    }),
  );
  render(
    <ApiProvider>
      <MemoryRouter>
        <Title />
      </MemoryRouter>
    </ApiProvider>,
  );
  return screen.getByRole('button');
}

const tapAt = (on: HTMLElement, ms: number) => {
  const e = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }); // iOS: always the first
  Object.defineProperty(e, 'timeStamp', { value: ms });
  fireEvent(on, e);
};

afterEach(() => {
  posted.length = 0;
});

describe('three taps on a title', () => {
  it('switch presenting once, where the browser calls each the first', async () => {
    const title = show();
    for (const ms of [1000, 1300, 1600, 1900]) tapAt(title, ms); // a fourth starts over
    await waitFor(() => {
      expect(posted).toEqual(['/api/display/presenting']);
    });
  });

  it('do nothing when they are slow', () => {
    const title = show();
    for (const ms of [1000, 1300, 2300]) tapAt(title, ms);
    expect(posted).toEqual([]);
  });
});
