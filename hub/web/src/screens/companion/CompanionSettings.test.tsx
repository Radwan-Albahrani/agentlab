import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { Channel, SettingField } from '../../api/types';
import { CompanionSettings } from './CompanionSettings';

vi.mock('../../api/queries', () => ({
  useCompanionSecrets: () => ({ data: { items: [] } }),
  useChannelsRefresh: () => [false, () => undefined],
}));
vi.mock('../../api/useAct', () => ({ useAct: () => () => Promise.resolve(true) }));
vi.mock('../../lib/feedback', () => ({ useFeedback: () => ({ confirm: () => Promise.resolve(false) }) }));

const fields: SettingField[] = [
  {
    key: 'mode',
    label: 'When it takes work',
    type: 'choice',
    value: 'tag',
    options: [{ value: 'tag', label: 'Restricted' }],
    group: 'who',
  },
  {
    key: 'access',
    label: 'People who can give it work',
    type: 'people',
    value: ['U_ALI', 'U_SARA', '491701234567@s.whatsapp.net'],
    options: [
      { value: 'U_ALI', label: 'Ali' },
      { value: 'U_SARA', label: 'Sara' },
    ],
    group: 'who',
  },
  { key: 'requests_channel', label: 'Requests channel', type: 'text', source: 'channels', value: 'C1', group: 'who' },
];

function show(member: boolean) {
  const channels: Channel[] = [{ id: 'C1', name: 'leafy-requests', member }];
  render(
    <MemoryRouter>
      <CompanionSettings name="leafy" display="Leafy" fields={fields} channels={channels} apps={['slack', 'whatsapp']} />
    </MemoryRouter>,
  );
}

const region = (name: string) => screen.getByRole('region', { name });

describe('companion settings: who can use it', () => {
  it('is one card with a folded section per chat app, each saying who in one line', async () => {
    show(true);
    const who = region('Who can use Leafy');
    expect(within(who).queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(within(region('Slack')).getByText('Restricted · you + 2 people · Requests: #leafy-requests')).toBeTruthy();
    expect(within(region('WhatsApp')).getByText('you + 1 person')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Their number' })).toBeNull();
    await userEvent.click(within(region('WhatsApp')).getByRole('button', { name: 'Show' }));
    expect(within(region('WhatsApp')).getByRole('textbox', { name: 'Their number' })).toBeTruthy();
    expect(within(region('WhatsApp')).getByText('+491701234567')).toBeTruthy();
    expect(within(region('Slack')).queryByText('Ali')).toBeNull();
  });

  it('opens a section while it needs you: a requests channel it is not in yet', () => {
    show(false);
    expect(within(region('Slack')).getByText('Not in #leafy-requests')).toBeTruthy();
    expect(within(region('Slack')).getByRole('button', { name: 'Hide' })).toBeTruthy();
    expect(within(region('Slack')).getByText('Ali')).toBeTruthy();
    expect(within(region('WhatsApp')).getByRole('button', { name: 'Show' })).toBeTruthy();
  });
});
