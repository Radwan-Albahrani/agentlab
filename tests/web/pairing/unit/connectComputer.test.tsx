import { fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider } from '../../../../apps/web/src/shared/api/provider';
import type { Connector } from '@agentlab/core/accounts';
import type { ConnectorLink } from '@agentlab/core/local-rules';
import { hubArgument, installCommand } from '@agentlab/core/local-rules';
import { AskProvider } from '@agentlab/ui';
import { copyText } from '../../../../apps/web/src/shared/hooks/act';
import { ConnectComputer, startCommand, WAYS } from '../../../../apps/web/src/features/pairing/screens/connectComputer';
import { AddConnector, ConnectorRow } from '../../../../apps/web/src/features/sign-ins/screens/signIns';

vi.mock('../../../../apps/web/src/shared/hooks/act', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  copyText: vi.fn<(text: string, what?: string) => Promise<void>>(() => Promise.resolve()),
}));

function open(onAdd = vi.fn<() => void>()) {
  render(<ConnectComputer agent="sara" onAdd={onAdd} />);
  fireEvent.click(screen.getByRole('button', { name: /Connect your computer/ }));
  return onAdd;
}

function byHand(onAdd = vi.fn<() => void>()) {
  open(onAdd);
  fireEvent.click(screen.getByRole('button', { name: /Set it up by hand/ }));
  return onAdd;
}

const HUB = hubArgument(window.location.origin, 'sara');

describe('connect your computer with one command', () => {
  it('leads with the install command for the chosen system, carrying this agent’s sign-ins page', () => {
    open();
    fireEvent.click(screen.getByRole('radio', { name: 'Linux' }));
    expect(screen.getByText(installCommand('linux', HUB))).toBeTruthy();
    expect(screen.getByText('Run this in a terminal')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Windows' }));
    expect(screen.getByText(installCommand('windows', HUB))).toBeTruthy();
    expect(screen.getByText('Run this in PowerShell')).toBeTruthy();
    // the manual guide stays folded away until asked for
    expect(screen.queryByText('1 · Run the server on your computer')).toBeNull();
  });

  it('Copy copies the command exactly as shown', () => {
    open();
    fireEvent.click(screen.getByRole('radio', { name: 'macOS' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy: Run this in a terminal' }));
    expect(copyText).toHaveBeenCalledWith(installCommand('mac', HUB), 'Command copied');
  });

  it('Add your computer opens the add form', () => {
    const onAdd = open();
    fireEvent.click(screen.getByRole('button', { name: /Add your computer/ }));
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  function form(computer: boolean, prefill?: ConnectorLink) {
    render(
      <ApiProvider>
        <AskProvider>
          <AddConnector
            agent="sara"
            open
            computer={computer}
            onOpen={vi.fn<(computer: boolean) => void>()}
            onOpenChange={vi.fn<(open: boolean) => void>()}
            prefill={prefill}
          />
        </AskProvider>
      </ApiProvider>,
    );
  }

  it('the form for a computer is titled so and hints at a computer, not a service', () => {
    form(true);
    expect(screen.getByRole('dialog', { name: 'Your computer' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Name' }).getAttribute('placeholder')).toBe('my-laptop');
    expect(screen.getByRole('textbox', { name: 'Address' }).getAttribute('placeholder')).toBe('https://…/mcp');
  });

  it('the form agentlab-local’s link opens is filled in, and says so', () => {
    const link = { name: 'laptop', url: 'https://laptop.example.ts.net/mcp', token: 'ab'.repeat(32) };
    form(true, link);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('laptop');
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Address' }).value).toBe(link.url);
    expect(screen.getByLabelText<HTMLInputElement>('Token').value).toBe(link.token);
    expect(screen.getByText(/Filled in by agentlab-local/)).toBeTruthy();
  });
});

describe('connect your computer by hand', () => {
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
    byHand();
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
    byHand();
    fireEvent.click(screen.getByRole('radio', { name: 'Linux' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy: Start it' }));
    expect(copyText).toHaveBeenCalledWith(startCommand('files', 'linux'), 'Commands copied');
  });

  it('its own Add your computer opens the add sheet too', () => {
    const onAdd = byHand();
    const adds = screen.getAllByRole('button', { name: /Add your computer/ });
    expect(adds).toHaveLength(2);
    fireEvent.click(adds[1]!);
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
