import { render, screen, within } from '@testing-library/react';
import type { Companion } from '../../api/types';
import { Health } from './index';

const now = 1_800_000_000;

const companion = (over: Partial<Companion>): Companion =>
  ({
    name: 'leafy',
    app: 'slack',
    display: 'Leafy',
    profile: 'scout',
    state: 'live',
    problem: '',
    seen: now - 30,
    mine: true,
    apps: [app('slack', 'Slack', 'live')],
    health: { connected: true, down: [], workspace: 'https://acme.slack.com/', channels: 3, people: 5, agentUp: true },
    ...over,
  }) as Companion;

function app(id: string, name: string, state: Companion['apps'][number]['state']) {
  return {
    id,
    name,
    state,
    connected: state === 'live',
    detail: '',
    since: null,
    link: '',
    home: id === 'slack',
    paused: false,
    features: [],
  } as Companion['apps'][number];
}

const health = () => screen.getByRole('region', { name: 'Health' });

describe('companion Health', () => {
  it('says all good when everything answers', () => {
    render(<Health d={companion({})} now={now} go={() => undefined} />);
    const h = health();
    expect(within(h).getByText('All good')).toBeTruthy();
    expect(within(h).getAllByText('Connected · acme.slack.com').length).toBeGreaterThan(0);
    expect(within(h).getAllByText('Reaching it').length).toBeGreaterThan(0);
    expect(within(h).getAllByText('Up to date').length).toBeGreaterThan(0);
    expect(within(h).queryByRole('button', { name: 'Open the logs' })).toBeNull();
  });

  it('leads with the worst row, and a past error stays a quiet line', () => {
    render(
      <Health
        d={companion({
          apps: [app('slack', 'Slack', 'down')],
          health: { connected: false, down: ['Slack'], workspace: '', channels: 0, people: 0, agentUp: null },
          problem: 'token revoked',
        })}
        now={now}
        go={() => undefined}
      />,
    );
    const h = health();
    expect(within(h).getByText('Slack: Not reachable')).toBeTruthy();
    expect(within(h).getAllByText('Unknown').length).toBeGreaterThan(0);
    expect(within(h).getAllByText(/Last error, since recovered: token revoked/).length).toBeGreaterThan(0);
    expect(within(h).getByRole('button', { name: 'Open the logs' })).toBeTruthy();
  });

  it('names the app that is down, and the others stay connected', () => {
    render(
      <Health
        d={companion({
          state: 'disconnected',
          apps: [app('slack', 'Slack', 'live'), app('whatsapp', 'WhatsApp', 'down')],
          health: {
            connected: false,
            down: ['WhatsApp'],
            workspace: 'https://acme.slack.com/',
            channels: 3,
            people: 5,
            agentUp: true,
          },
        })}
        now={now}
        go={() => undefined}
      />,
    );
    const h = health();
    expect(within(h).getByText('WhatsApp: Not reachable')).toBeTruthy();
    expect(within(h).getAllByText('Connected · acme.slack.com').length).toBeGreaterThan(0);
    expect(within(h).queryByText(/Slack: Not/)).toBeNull();
  });

  it('warns about a template update that needs merging', () => {
    render(<Health d={companion({ templateUpdate: { state: 'conflict' } })} now={now} go={() => undefined} />);
    expect(within(health()).getByText('Template: Update needs merging')).toBeTruthy();
  });
});
