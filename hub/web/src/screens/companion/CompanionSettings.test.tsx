import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import type { Companion, SettingField } from '../../api/types';
import { SettingsList, SettingsPage, settingsTitle } from './CompanionSettings';

const posted = vi.hoisted((): [string, Record<string, unknown>, unknown][] => []);
vi.mock('../../api/queries', () => ({
  useCompanionSecrets: () => ({ data: { items: [{ file: 'github-app-id.txt', set: false, required: true, group: 'github' }] } }),
  useChannelsRefresh: () => [false, () => undefined],
}));
vi.mock('../../api/useAct', () => ({
  useAct: () => (url: string, body: Record<string, unknown>, opts: unknown) => {
    posted.push([url, body, opts]);
    return Promise.resolve(true);
  },
}));

beforeEach(() => {
  posted.length = 0;
});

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
    app_of: { U_ALI: 'slack', U_SARA: 'slack', '491701234567@s.whatsapp.net': 'whatsapp' },
    group: 'who',
  },
  { key: 'requests_channel', label: 'Requests channel', type: 'text', source: 'channels', value: 'C1', group: 'who' },
  { key: 'reviews_on', label: 'Reviews pull requests', type: 'bool', value: true, group: 'reviews' },
  { key: 'review_note', label: 'Review note', type: 'text', value: 'be kind', group: 'reviews', when: { reviews_on: ['true'] } },
  { key: 'workdir', label: 'Working folder', type: 'text', value: '/workspace/leafy', group: 'advanced' },
];

const leafy = (member = true) =>
  ({
    name: 'leafy',
    display: 'Leafy',
    profile: 'admin',
    app: 'slack',
    state: 'live',
    apps: [
      { id: 'slack', name: 'Slack', state: 'live' },
      { id: 'whatsapp', name: 'WhatsApp', state: 'down' },
    ],
    settings: fields,
    channels: [{ id: 'C1', name: 'leafy-requests', member }],
  }) as unknown as Companion;

const inRouter = (ui: ReactNode) => render(<MemoryRouter>{ui}</MemoryRouter>);
const link = (name: string | RegExp) => screen.getByRole('link', { name });

describe('companion settings: the list', () => {
  it('lists its pages, each row a link with its current value', () => {
    inRouter(<SettingsList d={leafy()} health="All good" />);
    expect(link(/Chat apps/).getAttribute('href')).toBe('/agents/admin/leafy/settings/channels');
    expect(link(/Chat apps/).textContent).toContain('Slack, WhatsApp');
    const who = screen.getByRole('list', { name: 'Who can use Leafy' });
    const slack = within(who).getByRole('link', { name: /Slack/ });
    expect(slack.getAttribute('href')).toBe('/agents/admin/leafy/settings/who-slack');
    expect(slack.textContent).toContain('Restricted · you + 2 people · Requests: #leafy-requests');
    expect(within(who).getByRole('link', { name: /WhatsApp/ }).textContent).toContain('you + 1 person');
    expect(link(/Notifications & routing/).getAttribute('href')).toBe('/agents/admin/leafy/settings/routing');
    expect(link(/Pull request reviews/).textContent).toContain('Reviews pull requests · be kind');
    // no raw path, and no summary at all for Advanced
    expect(link(/Advanced/).textContent).toBe('Advanced');
    expect(screen.queryByText(/workspace/)).toBeNull();
    expect(link(/Connection/).textContent).toContain('1 to set');
    expect(link(/Diagnostics/).textContent).toContain('All good');
  });

  it('says when a requests channel names one it is not in', () => {
    inRouter(<SettingsList d={leafy(false)} />);
    const who = screen.getByRole('list', { name: 'Who can use Leafy' });
    expect(within(who).getByRole('link', { name: /Slack/ }).textContent).toContain('Not in #leafy-requests');
  });

  it('removes only through a confirm naming the action', async () => {
    inRouter(<SettingsList d={leafy()} />);
    await userEvent.click(screen.getByRole('button', { name: /Remove Leafy/ }));
    expect(posted.map(([url, body]) => [url, body])).toEqual([['/api/companions/leafy/remove', {}]]);
    expect(posted[0]?.[2]).toMatchObject({ confirm: { action: 'Remove', danger: true } });
  });

  it('shows the empty card while no settings are published', () => {
    inRouter(<SettingsList d={{ ...leafy(), settings: undefined }} />);
    expect(screen.getByText('No settings published')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Notifications/ })).toBeNull();
  });

  it('titles its pages', () => {
    expect(settingsTitle(leafy(), 'who-slack')).toBe('Slack access');
    expect(settingsTitle({ ...leafy(), apps: [leafy().apps[0]!] }, 'who-slack')).toBe('Who can use Leafy');
    expect(settingsTitle(leafy(), 'routing')).toBe('Notifications & routing');
    expect(settingsTitle(leafy(), 'who-telegram')).toBeNull();
    expect(settingsTitle(leafy(), 'nope')).toBeNull();
  });
});

describe('companion settings: a page saves on Save only', () => {
  const save = () => screen.getByRole('button', { name: 'Save' });

  it('posts nothing until Save, then only the changed keys', async () => {
    inRouter(<SettingsPage d={leafy()} page="reviews" />);
    expect(save().hasAttribute('disabled') || save().getAttribute('aria-disabled') === 'true').toBe(true);
    const note = screen.getByRole('textbox', { name: 'Review note' });
    await userEvent.clear(note);
    await userEvent.type(note, 'be brief');
    expect(posted).toEqual([]);
    await userEvent.click(save());
    expect(posted).toEqual([['/api/companions/leafy/settings', { key: 'review_note', value: 'be brief' }, { quiet: true }]]);
    await expect(screen.findByText('Saved')).resolves.toBeTruthy();
  });

  it('shows fields by the draft: switching reviews off hides the note until Cancel', async () => {
    inRouter(<SettingsPage d={leafy()} page="reviews" />);
    await userEvent.click(screen.getByRole('switch', { name: 'Reviews pull requests' }));
    expect(screen.queryByRole('textbox', { name: 'Review note' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('textbox', { name: 'Review note' })).toBeTruthy();
    expect(posted).toEqual([]);
  });

  it("sends people one at a time, and only this app's", async () => {
    inRouter(<SettingsPage d={leafy()} page="who-slack" />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove Ali' }));
    expect(screen.queryByText('Ali')).toBeNull();
    expect(posted).toEqual([]);
    await userEvent.click(save());
    expect(posted).toEqual([['/api/companions/leafy/settings', { key: 'access', person: 'U_ALI', on: false }, { quiet: true }]]);
  });

  it('adds WhatsApp people by number on their own, with no Save', () => {
    inRouter(<SettingsPage d={leafy()} page="who-whatsapp" />);
    expect(screen.getByRole('textbox', { name: 'Their number' })).toBeTruthy();
    expect(screen.getByText('+491701234567')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('shows a Discord group with its own people, and removes one by its qualified id', async () => {
    const omar = 'discord:1093456789012345678';
    const access = fields[1]!;
    const d = {
      ...leafy(),
      apps: [...leafy().apps, { id: 'discord', name: 'Discord', state: 'live' }],
      settings: fields.map((f) =>
        f === access
          ? {
              ...f,
              value: [...(f.value as string[]), omar],
              options: [...(f.options ?? []), { value: omar, label: 'Omar' }],
              app_of: { ...f.app_of, [omar]: 'discord' },
            }
          : f,
      ),
    } as Companion;
    expect(settingsTitle(d, 'who-discord')).toBe('Discord access');
    inRouter(<SettingsPage d={d} page="who-discord" />);
    expect(screen.getByText('Omar')).toBeTruthy();
    expect(screen.queryByText('Ali')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Remove Omar' }));
    await userEvent.click(save());
    expect(posted).toEqual([['/api/companions/leafy/settings', { key: 'access', person: omar, on: false }, { quiet: true }]]);
  });

  it('draws nothing for a page it does not handle', () => {
    const { container } = inRouter(<SettingsPage d={leafy()} page="routing" />);
    expect(container.textContent).toBe('');
  });
});
