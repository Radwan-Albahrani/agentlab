import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { Companion, CompanionApp } from '../../api/types';
import { Channels } from './Channels';

vi.mock('../../api/useAct', () => ({ useAct: () => () => Promise.resolve(true) }));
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

  it('sends setting a channel up and linking WhatsApp to the Channels page', () => {
    show([
      app({ id: 'telegram', name: 'Telegram', state: 'needs_setup', detail: 'missing telegram-bot-token.txt' }),
      app({ id: 'whatsapp', name: 'WhatsApp', state: 'pairing', detail: 'not linked' }),
    ]);
    expect(within(card('Telegram')).getByText('To set up')).toBeTruthy();
    expect(within(card('Telegram')).getByText(/missing telegram-bot-token.txt/)).toBeTruthy();
    for (const name of ['Telegram', 'WhatsApp'])
      expect(within(card(name)).getByRole('link', { name: 'Open Channels' }).getAttribute('href')).toBe('/channels');
    expect(within(card('WhatsApp')).queryByRole('button', { name: 'Show a QR code' })).toBeNull();
  });

  it('shows what a Discord bot still lacks instead of Telegram Start', () => {
    const lacks = 'Discord only lets a bot message someone who shares a server with it: add the bot to one of yours.';
    show([app({ home: true }), app({ id: 'discord', name: 'Discord', state: 'pairing', detail: lacks })]);
    expect(within(card('Discord')).getByText(lacks)).toBeTruthy();
    expect(within(card('Discord')).queryByText(/press/)).toBeNull();
  });

  it('marks the home, and offers Make home and Pause on another live channel only', () => {
    show([app({ home: true }), app({ id: 'telegram', name: 'Telegram' })]);
    expect(within(card('Slack')).getByText('Home')).toBeTruthy();
    for (const name of ['Make home', 'Pause']) {
      expect(within(card('Slack')).queryByRole('button', { name })).toBeNull();
      expect(within(card('Telegram')).getByRole('button', { name })).toBeTruthy();
    }
    expect(within(card('Telegram')).getByRole('button', { name: 'Send me a test' })).toBeTruthy();
  });

  it('offers Turn on for a paused channel', () => {
    show([app({ home: true }), app({ id: 'telegram', name: 'Telegram', state: 'paused', paused: true })]);
    expect(within(card('Telegram')).getByText('Paused')).toBeTruthy();
    expect(within(card('Telegram')).getByRole('button', { name: 'Turn on' })).toBeTruthy();
  });

  it('shows a switch for each feature its app can do, as you set it', () => {
    const topics = { key: 'topics', label: 'Topics as task threads', help: 'A topic per task.', type: 'bool', value: false };
    show([app({ home: true }), app({ id: 'telegram', name: 'Telegram', features: [topics] })]);
    expect(within(card('Telegram')).getByRole('switch', { name: 'Topics as task threads' }).getAttribute('aria-checked')).toBe(
      'false',
    );
    expect(within(card('Slack')).queryByRole('switch')).toBeNull();
  });

  it('points to the Channels page to attach it, with nothing attached yet', () => {
    show([]);
    expect(screen.getByRole('link', { name: 'Attach it on a channel' }).getAttribute('href')).toBe('/channels');
  });

  it('tells a live WhatsApp channel how to call it and lets you change the word', () => {
    const word = { key: 'trigger', label: 'Word that calls it', help: 'A slash word.', type: 'text', value: '/leafy' };
    show([app({ home: true }), app({ id: 'whatsapp', name: 'WhatsApp', link: 'https://wa.me/491701234567', features: [word] })]);
    const wa = card('WhatsApp');
    expect(within(wa).getByText('/leafy')).toBeTruthy();
    expect(within(wa).getByRole('link', { name: 'Open your own chat' }).getAttribute('href')).toBe('https://wa.me/491701234567');
    expect(within(wa).getByRole<HTMLInputElement>('textbox').value).toBe('/leafy');
  });
});
