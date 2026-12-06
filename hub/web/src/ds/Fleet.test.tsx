import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AgentGlanceCard, GlanceStrip } from './Fleet';
import { UsageBars } from './UsageBars';

const card = (extra: Partial<Parameters<typeof AgentGlanceCard>[0]> = {}) =>
  render(
    <MemoryRouter>
      <AgentGlanceCard
        name="sara"
        to="/agents/sara"
        state={{ label: 'Working', tone: 'info', live: true }}
        since="Active now"
        line=""
        stats={[
          { label: 'Working', value: 2, tone: 'info' },
          { label: 'Asking you', value: 1, tone: 'warn' },
        ]}
        companions={[
          {
            name: 'helper',
            title: 'Helper',
            app: 'telegram',
            detail: 'Telegram',
            live: true,
            waiting: 0,
            to: '/companions/helper',
          },
          {
            name: 'pepper',
            title: 'Pepper',
            app: 'whatsapp',
            detail: 'WhatsApp',
            live: true,
            waiting: 3,
            to: '/companions/pepper',
          },
        ]}
        noCompanions="No companion"
        {...extra}
      />
    </MemoryRouter>,
  );

describe('AgentGlanceCard', () => {
  it('opens the agent from its head, which reads its state in words', () => {
    card();
    const head = screen.getByRole('link', { name: /sara/ });
    expect(head.getAttribute('href')).toBe('/agents/sara');
    expect(head.textContent).toContain('Working');
    expect(head.textContent).toContain('Active now');
  });

  it('lists its counts as terms and values', () => {
    card();
    const counts = screen.getAllByRole('term').map((t) => `${t.textContent}=${t.nextElementSibling?.textContent}`);
    expect(counts).toEqual(['Working=2', 'Asking you=1']);
  });

  it('joins its companions under it, each opening its page, with what waits there or whether it is live', () => {
    card();
    const list = screen.getByRole('list', { name: 'sara’s companions' });
    const [helper, pepper] = within(list).getAllByRole('link');
    expect([helper?.getAttribute('href'), pepper?.getAttribute('href')]).toEqual(['/companions/helper', '/companions/pepper']);
    expect(helper?.textContent).toContain('Live');
    expect(within(list).getByLabelText('3 waiting on you').closest('a')).toBe(pepper);
  });

  it('says so when it has no companion, and shows its notes', () => {
    card({ companions: [], notes: [{ tone: 'warn', text: '2 chats paused for the usage limit' }] });
    expect(screen.queryByRole('list', { name: 'sara’s companions' })).toBeNull();
    expect(screen.getByText('No companion')).toBeTruthy();
    expect(screen.getByText('2 chats paused for the usage limit')).toBeTruthy();
  });
});

describe('GlanceStrip', () => {
  it('shows each count, linking those that have a page', () => {
    render(
      <MemoryRouter>
        <GlanceStrip
          label="At a glance"
          tiles={[
            { label: 'Working', value: 4, tone: 'info' },
            { label: 'Waiting on you', value: 0, tone: 'warn', to: '/' },
          ]}
        />
      </MemoryRouter>,
    );
    const items = within(screen.getByRole('list', { name: 'At a glance' })).getAllByRole('listitem');
    expect(items.map((i) => i.textContent)).toEqual(['Working4', 'Waiting on you0']);
    expect(screen.getByRole('link', { name: /Waiting on you/ }).getAttribute('href')).toBe('/');
  });
});

describe('UsageBars', () => {
  it('draws a meter per window with its name, reset and percentage, kept in range', () => {
    render(
      <ul>
        <UsageBars
          windows={[
            { label: '5 hours', used: 42.4, resets: 'resets in 2 h' },
            { label: 'Week', used: 130, resets: '' },
          ]}
        />
      </ul>,
    );
    const meters = screen.getAllByRole('meter');
    expect(meters.map((m) => m.getAttribute('aria-valuenow'))).toEqual(['42', '100']);
    expect(meters[0]?.textContent ?? screen.getByText(/resets in 2 h/).textContent).toContain('resets in 2 h');
  });
});
