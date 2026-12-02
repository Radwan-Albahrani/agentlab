import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { Companion, CompanionApp } from '../../api/types';
import { Channels } from './Channels';

vi.mock('../../api/queries', () => ({ useCompanionSecrets: () => ({ data: { items: [] } }) }));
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
    expect(within(card('Slack')).getByText('Down')).toBeTruthy();
    expect(within(card('Slack')).getByText('Down, lost 10 min ago: refused')).toBeTruthy();
    expect(within(card('Slack')).getByRole('button', { name: 'Restart' })).toBeTruthy();
    expect(within(card('Telegram')).getByText('Waiting for you')).toBeTruthy();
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
    expect(await screen.findByRole('button', { name: 'Add Slack' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add Telegram' })).toBeNull();
    expect(screen.getByText(/WhatsApp is coming/)).toBeTruthy();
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
    show([app({ home: true }), app({ id: 'telegram', name: 'Telegram' })]);
    expect(screen.queryByRole('button', { name: 'Add a channel' })).toBeNull();
  });
});
