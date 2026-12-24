import { render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { CompanionsOrChannels } from '@/features/companions';
import { ApiProvider } from '@/shared/api/provider';

function Page({ value }: { value: 'companions' | 'channels' | 'people' }) {
  return (
    <>
      <p>{useLocation().pathname}</p>
      <CompanionsOrChannels value={value} />
    </>
  );
}

function show(value: 'companions' | 'channels', channels: boolean) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({ attention: 0, agents: [], channels }))),
  );
  render(
    <ApiProvider>
      <MemoryRouter initialEntries={[`/${value}`]}>
        <Page value={value} />
      </MemoryRouter>
    </ApiProvider>,
  );
}

describe('Companions, Channels and People', () => {
  it('while the Channels page is hidden, a link to it lands on Companions', async () => {
    show('channels', false);
    expect(await screen.findByText('/companions')).toBeTruthy();
  });

  it('shown, the three are a tap apart', async () => {
    show('channels', true);
    expect(await screen.findByRole('radio', { name: 'People' })).toBeTruthy();
    expect(screen.getByText('/channels')).toBeTruthy();
  });
});
