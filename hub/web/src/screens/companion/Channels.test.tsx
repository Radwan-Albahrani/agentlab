import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { Companion, CompanionApp } from '../../api/types';
import { Channels } from './Channels';

vi.mock('../../api/queries', () => ({ useCompanionSecrets: () => ({ data: { items: [] } }) }));
vi.mock('../../api/useAct', () => ({ useAct: () => () => Promise.resolve(true) }));

const app = (over: Partial<CompanionApp>): CompanionApp => ({
  id: 'slack',
  name: 'Slack',
  connected: true,
  state: 'live',
  detail: '',
  since: null,
  link: '',
  home: false,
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

  it('marks the home, and offers Make home on another live channel only', () => {
    show([app({ home: true }), app({ id: 'telegram', name: 'Telegram' })]);
    expect(within(card('Slack')).getByText('Home')).toBeTruthy();
    expect(within(card('Slack')).queryByRole('button', { name: 'Make home' })).toBeNull();
    expect(within(card('Telegram')).getByRole('button', { name: 'Make home' })).toBeTruthy();
  });

  it('offers the apps it is not on yet', () => {
    show([app({ id: 'telegram', name: 'Telegram' })]);
    expect(within(card('Slack')).getByRole('button', { name: 'Add Slack' })).toBeTruthy();
    expect(within(card('Telegram')).queryByRole('button', { name: 'Add Telegram' })).toBeNull();
  });
});
