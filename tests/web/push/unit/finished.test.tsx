import { fireEvent, render, screen } from '@testing-library/react';
import type { Notifications as Data } from '@agentlab/core/hub-system';
import { AskProvider } from '@agentlab/ui';
import { ApiProvider } from '@/shared/api/provider';
import { FinishedChats } from '@/features/push/screens/Notifications';

const data = (finished: Data['settings']['finished']): Data => ({
  configured: true,
  barkUp: true,
  barkPublic: 'https://bark.example.com',
  person: 'sara@example.com',
  agents: 1,
  watching: 1,
  settings: {
    deviceKey: '',
    minMinutes: 5,
    finished,
    muted: false,
    encrypt: false,
    encKey: '',
    reregister: null,
  },
  alerts: null,
  recent: [],
});

const show = (finished: Data['settings']['finished']) =>
  render(
    <ApiProvider>
      <AskProvider>
        <FinishedChats d={data(finished)} />
      </AskProvider>
    </ApiProvider>,
  );

describe('which finished chats push', () => {
  it('asks how long a chat must run only while every chat pushes', () => {
    show('every');
    expect(screen.getByRole('radio', { name: 'Every chat', checked: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: /At least: 5 minutes/ })).toBeTruthy();
  });

  it('drops that row when the agent says when', () => {
    show('agent');
    expect(screen.getByRole('radio', { name: /When the agent says so/, checked: true })).toBeTruthy();
    expect(screen.queryByText('At least')).toBeNull();
  });

  it('saves the choice', async () => {
    const posted: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        posted.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') });
        return Promise.resolve(Response.json({ ok: true, message: 'Saved.' }));
      }),
    );
    show('every');
    fireEvent.click(screen.getByRole('radio', { name: 'When the agent says so' }));
    await vi.waitFor(() => {
      expect(posted).toContainEqual({ url: '/api/notify/finished', body: { finished: 'agent' } });
    });
  });
});
