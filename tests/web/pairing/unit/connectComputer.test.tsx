import { fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider } from '../../../../apps/web/src/shared/api/provider';
import type { Connector } from '@agentlab/core/accounts';
import { AskProvider } from '@agentlab/ui';
import { copyText } from '../../../../apps/web/src/shared/hooks/act';
import { ConnectComputer, startCommand, WAYS } from '../../../../apps/web/src/features/pairing/screens/connectComputer';
import { ConnectorRow } from '../../../../apps/web/src/features/sign-ins/screens/signIns';

vi.mock('../../../../apps/web/src/shared/hooks/act', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  copyText: vi.fn<(text: string, what?: string) => Promise<void>>(() => Promise.resolve()),
}));

function open(onAdd = vi.fn<() => void>()) {
  render(<ConnectComputer onAdd={onAdd} />);
  fireEvent.click(screen.getByRole('button', { name: /Connect your computer/ }));
  return onAdd;
}

describe('connect your computer', () => {
  it('the start command keeps the token out of argv and listens on loopback only', () => {
    for (const os of ['mac', 'windows', 'linux'] as const) {
      for (const level of ['files', 'terminal'] as const) {
        const text = startCommand(level, os);
        expect(text).toContain('SUPERGATEWAY_API_KEY');
        expect(text).toContain('--host 127.0.0.1');
        expect(text).toContain('--outputTransport streamableHttp --stateful');
        expect(text).not.toContain('--apiKey');
      }
    }
    expect(startCommand('files', 'mac')).toContain('server-filesystem --confine-roots $HOME/projects');
    expect(startCommand('terminal', 'windows')).toContain('desktop-commander@latest');
  });

  it('every way to reach it says what it costs and how to close it, and none is a quick tunnel', () => {
    expect(WAYS.map((w) => w.key)).toEqual(['tailscale', 'ngrok', 'cloudflare', 'proxy', 'network']);
    for (const w of WAYS) {
      expect(w.detail).not.toBe('');
      expect(w.close).not.toBe('');
      expect(w.address).toMatch(/\/mcp$/);
      expect(JSON.stringify(w.commands)).not.toContain('trycloudflare');
    }
  });

  it('the guide shows both levels, the commands for the chosen system, and the ways to reach it', () => {
    open();
    expect(screen.getByRole('radio', { name: /Files only/ }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText('It acts as you')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Files and terminal/ }));
    expect(screen.getByText('It acts as you')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Linux' }));
    expect(screen.getByText(/openssl rand -hex 32/)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Windows' }));
    expect(screen.getByText(/RandomNumberGenerator/)).toBeTruthy();
    expect(screen.getByText('tailscale funnel --bg 8000')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /Cloudflare Tunnel/ }));
    expect(screen.getByText(/cloudflared tunnel run --token/)).toBeTruthy();
    expect(screen.getByText(/Quick tunnels/)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /Same private network/ }));
    expect(screen.getByText(/ipconfig/)).toBeTruthy();
  });

  it('Copy copies the commands exactly as shown', () => {
    open();
    fireEvent.click(screen.getByRole('radio', { name: 'Linux' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy: Start it' }));
    expect(copyText).toHaveBeenCalledWith(startCommand('files', 'linux'), 'Commands copied');
  });

  it('Add your computer opens the add sheet', () => {
    const onAdd = open();
    fireEvent.click(screen.getByRole('button', { name: /Add your computer/ }));
    expect(onAdd).toHaveBeenCalledTimes(1);
  });
});

describe('a token connector', () => {
  const laptop: Connector = {
    key: 'laptop',
    name: 'laptop',
    what: 'laptop.example.com',
    added: true,
    custom: true,
    ready: true,
    token: true,
    offline: false,
  };

  function row(c: Connector) {
    const posted: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        posted.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        return Promise.resolve(Response.json({ message: '' }));
      }),
    );
    render(
      <ApiProvider>
        <AskProvider>
          <ConnectorRow agent="sara" c={c} />
        </AskProvider>
      </ApiProvider>,
    );
    return posted;
  }

  it('is ready with no sign-in', () => {
    row(laptop);
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.queryByText('Signed out')).toBeNull();
  });

  it('says offline when its address answers nothing', () => {
    row({ ...laptop, ready: false, offline: true });
    expect(screen.getByText('Offline')).toBeTruthy();
    expect(screen.getByText('Not answering right now')).toBeTruthy();
  });

  it('says so when its token is turned down', () => {
    row({ ...laptop, ready: false, offline: false });
    expect(screen.getByText('Refused')).toBeTruthy();
  });

  it('Disconnect asks, then removes it', async () => {
    const posted = row(laptop);
    fireEvent.click(screen.getByRole('button', { name: 'laptop options' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Disconnect/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    await vi.waitFor(() => {
      expect(posted).toContainEqual({ action: 'mcp-remove', p: 'laptop' });
    });
  });
});
