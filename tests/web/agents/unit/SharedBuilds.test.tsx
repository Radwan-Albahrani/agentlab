import { fireEvent, render, screen } from '@testing-library/react';
import { AskProvider } from '@agentlab/ui';
import { ApiProvider } from '@/shared/api/provider';
import { SharedBuilds } from '@/features/agents/screens/sharedBuilds';

function show(share: 'off' | 'person' | 'everyone', disabled = false) {
  const asked: [string, unknown][] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const at = new URL(url, 'http://hub.example.com').pathname;
      if (init?.method === 'POST') asked.push([at, JSON.parse(init.body as string)]);
      return Promise.resolve(Response.json({ ok: true, message: 'changing' }));
    }),
  );
  render(
    <ApiProvider>
      <AskProvider>
        <SharedBuilds share={share} disabled={disabled} />
      </AskProvider>
    </ApiProvider>,
  );
  return asked;
}

test('the row says who shares, and a choice is asked of the hub', async () => {
  const asked = show('person');
  expect(screen.getByRole('button', { name: /Who shares/ }).textContent).toContain('Each person’s own agents');
  fireEvent.click(screen.getByRole('button', { name: /Who shares/ }));
  const sheet = await screen.findByRole('dialog');
  expect(sheet.textContent).toContain('Anyone’s agent with the very same code can use it.');
  expect(screen.getAllByRole('radio')).toHaveLength(3);
  fireEvent.click(screen.getByRole('radio', { name: /Everyone who has the same code/ }));
  await vi.waitFor(() => {
    expect(asked).toEqual([['/api/manage/builds', { share: 'everyone' }]]);
  });
});

test('the choice it already has asks nothing', async () => {
  const asked = show('off');
  fireEvent.click(screen.getByRole('button', { name: /Who shares/ }));
  fireEvent.click(await screen.findByRole('radio', { name: /^Off/ }));
  expect(asked).toEqual([]);
});
