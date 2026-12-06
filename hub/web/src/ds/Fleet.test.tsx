import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { FleetEntry } from '../lib/fleet';
import { FleetGroup, FleetQuiet, FleetRow } from './Fleet';
import { UsageBars } from './UsageBars';

const sara: FleetEntry = {
  name: 'sara',
  title: 'sara',
  host: false,
  mine: true,
  up: true,
  to: '/agents/sara',
  lane: 'attention',
  state: { label: 'Working', tone: 'info', live: true },
  reason: { tone: 'warn', text: 'Pepper: 3 waiting on you' },
  waiting: 3,
  detail: '1 chat running · 2 done in 6 h',
  since: 'now',
  companions: [
    { name: 'helper', title: 'Helper', app: 'telegram', apps: 'Telegram', live: true, waiting: 0, to: '/companions/helper' },
    { name: 'pepper', title: 'Pepper', app: 'whatsapp', apps: 'WhatsApp', live: true, waiting: 3, to: '/companions/pepper' },
  ],
};

const row = (extra: Partial<Parameters<typeof FleetRow>[0]> = {}) =>
  render(
    <MemoryRouter>
      <FleetGroup title="Needs attention" count={1}>
        <FleetRow entry={sara} {...extra} />
      </FleetGroup>
    </MemoryRouter>,
  );

describe('FleetRow', () => {
  it('opens the agent from its name, which reads its state and why it needs you', () => {
    row();
    const name = screen.getByRole('link', { name: 'sara · Working · Pepper: 3 waiting on you' });
    expect(name.getAttribute('href')).toBe('/agents/sara');
    expect(screen.getByText('Pepper: 3 waiting on you')).toBeTruthy();
    expect(screen.getByText('1 chat running · 2 done in 6 h')).toBeTruthy();
    expect(screen.getByText('now')).toBeTruthy();
  });

  it('sits in its lane’s titled group', () => {
    row();
    const group = screen.getByRole('region', { name: 'Needs attention' });
    expect(within(group).getAllByRole('listitem').length).toBeGreaterThan(0);
  });

  it('links each run on the board to its issue, saying the step it is on', () => {
    row({
      runs: [
        { key: 'ENG-5', title: 'ENG-5 Rate-limit the public API', step: 'Waiting on you', waiting: true, to: '/docket/ENG-5' },
      ],
    });
    const run = screen.getByRole('link', { name: 'ENG-5 Rate-limit the public API · Waiting on you' });
    expect(run.getAttribute('href')).toBe('/docket/ENG-5');
  });

  it('joins its companions under it, each opening its page, with what waits there or whether it is live', () => {
    row();
    const list = screen.getByRole('list', { name: 'sara’s companions' });
    const [helper, pepper] = within(list).getAllByRole('link');
    expect([helper?.getAttribute('href'), pepper?.getAttribute('href')]).toEqual(['/companions/helper', '/companions/pepper']);
    expect(helper?.textContent).toContain('Live');
    expect(within(list).getByLabelText('3 waiting on you').closest('a')).toBe(pepper);
  });

  it('adds its own action at the end, opening outside links in a new tab', () => {
    row({ action: { label: 'Chat', href: 'https://chat.example.test' } });
    const chat = screen.getByRole('link', { name: 'Chat' });
    expect(chat.getAttribute('href')).toBe('https://chat.example.test');
    expect(chat.getAttribute('target')).toBe('_blank');
  });

  it('has no companion list when it has none', () => {
    row({ entry: { ...sara, companions: [] } });
    expect(screen.queryByRole('list', { name: 'sara’s companions' })).toBeNull();
  });
});

describe('FleetQuiet', () => {
  it('folds the quiet agents into a line per kind, each name opening its page with its companions after it', () => {
    render(
      <MemoryRouter>
        <FleetQuiet
          lines={[
            { title: 'Idle', entries: [{ ...sara, lane: 'idle', since: '10 min ago', companions: sara.companions.slice(0, 1) }] },
            {
              title: 'Others',
              entries: [{ ...sara, name: 'basil', title: 'basil', to: '/agents/basil', since: '', companions: [] }],
            },
          ]}
        />
      </MemoryRouter>,
    );
    const idle = screen.getByRole('region', { name: 'Idle' });
    const link = within(idle).getByRole('link');
    expect(link.getAttribute('href')).toBe('/agents/sara');
    expect(link.textContent).toMatch(/sara\+ Helper10 min ago$/);
    expect(within(screen.getByRole('region', { name: 'Others' })).getByRole('link').textContent).toMatch(/basil$/);
  });
});

describe('UsageBars', () => {
  it('draws a meter per window with its name, percentage and reset, kept in range', () => {
    render(
      <ul>
        <UsageBars
          windows={[
            { label: '5 hours', used: 42.4, resets: '2 h' },
            { label: 'Week', used: 130, resets: '' },
          ]}
        />
      </ul>,
    );
    const meters = screen.getAllByRole('meter');
    expect(meters.map((m) => m.getAttribute('aria-label'))).toEqual(['5 hours used', 'Week used']);
    expect(meters.map((m) => m.getAttribute('aria-valuenow'))).toEqual(['42', '100']);
    expect(meters.map((m) => m.getAttribute('aria-valuetext'))).toEqual(['42%, resets in 2 h', '100%']);
    expect(meters[0]?.textContent).toContain('2 h');
  });
});
