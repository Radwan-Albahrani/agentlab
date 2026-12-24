import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchRef } from '@agentlab/core/watch';
import { MergedWork } from '@/features/docket/screens/MergedWork';

// A merged card's pull request: the offer to watch it, or the link to the watch it has already.

const api = vi.hoisted(() => ({
  read: undefined as { watches: []; refs: unknown[] } | undefined,
  act: vi.fn<(path: string, body: unknown) => Promise<void>>(() => Promise.resolve()),
}));
vi.mock('@/shared/api/queries', () => ({ useWatches: () => ({ data: api.read }) }));
vi.mock('@/shared/hooks/act', () => ({ useAct: () => api.act }));

const PR = { repo: 'acme/shop', number: 7, url: 'https://github.com/acme/shop/pull/7' };

function show(...refs: WatchRef[]) {
  api.read = { watches: [], refs };
  render(
    <MemoryRouter>
      <MergedWork card={{ watcher: 'mine', pr: PR }} />
    </MemoryRouter>,
  );
}

const ref = (id: string, state: WatchRef['state'], number = 7): WatchRef => ({ id, repo: 'Acme/Shop', number, state });

describe('MergedWork', () => {
  beforeEach(() => {
    api.act.mockClear();
  });

  it('offers to watch a pull request nothing watched, and starts that watch with one tap', async () => {
    show(ref('other', 'watching', 8));
    await userEvent.click(screen.getByRole('button', { name: 'Watch to production' }));
    expect(api.act).toHaveBeenCalledExactlyOnceWith('/api/agents/mine/watches/start', { pr: PR.url });
  });

  it('links to the running watch of it, with its state, however it was started', () => {
    show(ref('late', 'stopped'), ref('now', 'watching'));
    const link = screen.getByRole('link', { name: 'Watch: Checking' });
    expect(link.getAttribute('href')).toBe('/agents/mine?watch=now#watches');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('keeps the link once that watch is over', () => {
    show(ref('gone', 'done'));
    expect(screen.getByRole('link', { name: 'Watch: Done' })).toBeTruthy();
  });

  it('offers nothing where the agent’s watches can’t be read', () => {
    api.read = undefined;
    render(
      <MemoryRouter>
        <MergedWork card={{ watcher: 'mine', pr: PR }} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
