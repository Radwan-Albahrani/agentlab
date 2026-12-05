import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { Companion, CompanionApp, WhatsappLink } from '../../api/types';
import { Channels } from './Channels';

const mocks = vi.hoisted(() => ({ link: null as WhatsappLink | null, asked: [] as unknown[] }));
vi.mock('../../api/queries', () => ({
  useCompanionSecrets: () => ({ data: { items: [] } }),
  useWhatsappLink: (_name: string, on: boolean) => ({ data: on ? { link: mocks.link } : undefined, isError: false }),
}));
vi.mock('../../api/useAct', () => ({
  useAct: () => (url: string, body: unknown) => {
    mocks.asked.push([url, body]);
    return Promise.resolve(true);
  },
}));
vi.mock('../../ui/Qr', () => ({ Qr: ({ label }: { label: string }) => <img alt={label} /> })); // jsdom draws no canvas

const app = (over: Partial<CompanionApp>): CompanionApp => ({
  id: 'slack',
  name: 'Slack',
  connected: true,
  state: 'live',
  detail: '',
  since: null,
  link: '',
  home: false,
  paused: false,
  features: [],
  ...over,
});

function show(apps: CompanionApp[]) {
  const d = { name: 'leafy', display: 'Leafy', apps } as Companion;
  render(
    <MemoryRouter>
      <Channels d={d} />
    </MemoryRouter>,
  );
}

const card = (name: string) => screen.getByRole('region', { name });

describe('companion Channels', () => {
  it('shows each channel in the state the hub derived, with what that state asks of you', () => {
    show([
      app({ state: 'down', detail: 'refused', since: Date.now() / 1000 - 600 }),
      app({ id: 'telegram', name: 'Telegram', state: 'pairing', link: 'https://t.me/leafy_bot' }),
    ]);
    expect(within(card('Slack')).getByText('Offline')).toBeTruthy();
    expect(within(card('Slack')).getByText('Offline, lost 10 min ago: refused')).toBeTruthy();
    expect(within(card('Slack')).getByRole('button', { name: 'Restart' })).toBeTruthy();
    expect(within(card('Telegram')).getByText('Needs you')).toBeTruthy();
    expect(within(card('Telegram')).getByRole('img', { name: 'Telegram link to Leafy' })).toBeTruthy();
    expect(within(card('Telegram')).getByRole('link', { name: 'Open the bot' }).getAttribute('href')).toBe(
      'https://t.me/leafy_bot',
    );
  });

  it('gives a channel waiting for setup its steps, and a live one nothing to do', () => {
    show([app({}), app({ id: 'telegram', name: 'Telegram', state: 'needs_setup', detail: 'missing telegram-bot-token.txt' })]);
    expect(within(card('Slack')).getByText('Live')).toBeTruthy();
    expect(within(card('Slack')).queryByRole('button', { name: 'Restart' })).toBeNull();
    expect(within(card('Telegram')).getByText('To set up')).toBeTruthy();
    expect(within(card('Telegram')).getByText(/BotFather/)).toBeTruthy();
  });

  it('walks Discord from token to live: its steps, what its bot still lacks, then a live card', async () => {
    mocks.asked.length = 0;
    show([app({ home: true })]);
    await userEvent.click(screen.getByRole('button', { name: 'Add a channel' }));
    await userEvent.click(screen.getByRole('radio', { name: /Discord/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Add Discord' }));
    expect(mocks.asked).toEqual([['/api/companions/leafy/connect', { app: 'discord' }]]);
    expect(within(card('Discord')).getByText('Adding…')).toBeTruthy();
    cleanup();
    const discord = (over: Partial<CompanionApp>) => app({ id: 'discord', name: 'Discord', ...over });
    show([app({ home: true }), discord({ state: 'needs_setup', detail: 'missing discord-bot-token.txt' })]);
    const steps = card('Discord');
    expect(within(steps).getByRole('link', { name: 'Developer Portal' }).getAttribute('href')).toBe(
      'https://discord.com/developers/applications',
    );
    expect(within(steps).getByText('Message Content Intent')).toBeTruthy();
    expect(within(steps).getByText('Copy User ID')).toBeTruthy();
    cleanup();
    const lacks = 'Discord only lets a bot message someone who shares a server with it: add the bot to one of yours.';
    show([app({ home: true }), discord({ state: 'pairing', detail: lacks, link: 'https://discord.com/channels/@me' })]);
    expect(within(card('Discord')).getByText(lacks)).toBeTruthy();
    expect(within(card('Discord')).queryByText(/press/)).toBeNull(); // Telegram's Start isn't Discord's
    cleanup();
    show([app({ home: true }), discord({})]);
    expect(within(card('Discord')).getByText('Live')).toBeTruthy();
    expect(within(card('Discord')).getByRole('button', { name: 'Send me a test' })).toBeTruthy();
  });

  it('marks the home, and offers Make home and Pause on another live channel only', () => {
    show([app({ home: true }), app({ id: 'telegram', name: 'Telegram' })]);
    expect(within(card('Slack')).getByText('Home')).toBeTruthy();
    for (const name of ['Make home', 'Pause']) {
      expect(within(card('Slack')).queryByRole('button', { name })).toBeNull();
      expect(within(card('Telegram')).getByRole('button', { name })).toBeTruthy();
    }
  });

  it('offers Turn on for a paused channel', () => {
    show([app({ home: true }), app({ id: 'telegram', name: 'Telegram', state: 'paused', paused: true })]);
    expect(within(card('Telegram')).getByText('Paused')).toBeTruthy();
    expect(within(card('Telegram')).getByRole('button', { name: 'Turn on' })).toBeTruthy();
  });

  it('adds only an app it is not on yet, from a sheet', async () => {
    show([app({ id: 'telegram', name: 'Telegram', home: true })]);
    expect(within(card('Telegram')).getByRole('button', { name: 'Send me a test' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Add a channel' }));
    await expect(screen.findByRole('button', { name: 'Add Slack' })).resolves.toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add Telegram' })).toBeNull();
    expect(screen.getByRole('radio', { name: /WhatsApp/ })).toBeTruthy();
  });

  it('shows a switch for each feature its app can do, as you set it', () => {
    const topics = { key: 'topics', label: 'Topics as task threads', help: 'A topic per task.', type: 'bool', value: false };
    show([app({ home: true }), app({ id: 'telegram', name: 'Telegram', features: [topics] })]);
    expect(within(card('Telegram')).getByRole('switch', { name: 'Topics as task threads' }).getAttribute('aria-checked')).toBe(
      'false',
    );
    expect(within(card('Slack')).queryByRole('switch')).toBeNull();
  });

  it('has nothing to add once it is on every app', () => {
    show([
      app({ home: true }),
      app({ id: 'telegram', name: 'Telegram' }),
      app({ id: 'whatsapp', name: 'WhatsApp' }),
      app({ id: 'discord', name: 'Discord' }),
    ]);
    expect(screen.queryByRole('button', { name: 'Add a channel' })).toBeNull();
  });

  const whatsapp = (over: Partial<CompanionApp>) => app({ id: 'whatsapp', name: 'WhatsApp', state: 'pairing', ...over });

  it('links WhatsApp by a QR code from the card, shown only once the companion has it', async () => {
    mocks.link = null;
    mocks.asked.length = 0;
    show([app({ home: true }), whatsapp({ detail: 'not linked' })]);
    const wa = card('WhatsApp');
    expect(within(wa).getByText('Needs you')).toBeTruthy();
    expect(within(wa).queryByRole('img')).toBeNull();
    mocks.link = { state: 'qr', qr: 'data:image/png;base64,AA', expires: Date.now() / 1000 + 50 };
    await userEvent.click(within(wa).getByRole('button', { name: 'Show a QR code' }));
    expect(mocks.asked).toEqual([['/api/companions/leafy/whatsapp-link', {}]]);
    await expect(within(wa).findByRole('img', { name: 'WhatsApp code to link Leafy' })).resolves.toBeTruthy();
    expect(within(wa).getByText(/Linked devices → Link a device/)).toBeTruthy();
  });

  it('links WhatsApp with a code typed on the phone itself', async () => {
    mocks.link = null;
    mocks.asked.length = 0;
    show([app({ home: true }), whatsapp({ detail: 'logged out' })]);
    const wa = card('WhatsApp');
    expect(within(wa).getByText(/removed from your phone's Linked devices/)).toBeTruthy();
    await userEvent.click(within(wa).getByRole('button', { name: 'Link with a code' }));
    await userEvent.type(within(wa).getByRole('textbox', { name: /country code/ }), '+49 170 1234567');
    mocks.link = { state: 'code', code: 'ABCD-EFGH', expires: Date.now() / 1000 + 120 };
    await userEvent.click(within(wa).getByRole('button', { name: 'Get a code' }));
    expect(mocks.asked).toEqual([['/api/companions/leafy/whatsapp-link', { phone: '+49 170 1234567' }]]);
    await expect(within(wa).findByText('ABCD-EFGH')).resolves.toBeTruthy();
    expect(within(wa).getByText(/Link with phone number instead/)).toBeTruthy();
  });

  it('says why WhatsApp refused to link, with the buttons to try again', () => {
    mocks.link = { state: 'failed', error: 'phone number must be in international format' };
    show([app({ home: true }), whatsapp({ detail: 'linking' })]);
    expect(within(card('WhatsApp')).getByText('phone number must be in international format')).toBeTruthy();
    expect(within(card('WhatsApp')).getByRole('button', { name: 'Show a QR code' })).toBeTruthy();
  });

  it('tells a live WhatsApp channel how to call it and lets you change the word', () => {
    const word = { key: 'trigger', label: 'Word that calls it', help: 'A slash word.', type: 'text', value: '/leafy' };
    show([app({ home: true }), whatsapp({ state: 'live', link: 'https://wa.me/491701234567', features: [word] })]);
    const wa = card('WhatsApp');
    expect(within(wa).getByText('/leafy')).toBeTruthy();
    expect(within(wa).getByRole('link', { name: 'Open your own chat' }).getAttribute('href')).toBe('https://wa.me/491701234567');
    expect(within(wa).getByRole<HTMLInputElement>('textbox').value).toBe('/leafy');
    expect(within(wa).queryByRole('button', { name: 'Show a QR code' })).toBeNull();
  });
});
