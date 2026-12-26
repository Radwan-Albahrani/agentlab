import { fireEvent, render, screen } from '@testing-library/react';
import { AskProvider } from '@agentlab/ui';
import { ApiProvider } from '@/shared/api/provider';
import { CpusForEveryone, type Cpus } from '@/features/agents/screens/cpus';

function show(cpus: Cpus) {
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
        <CpusForEveryone cpus={cpus} disabled={false} />
      </AskProvider>
    </ApiProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: /CPUs for everyone/ }));
  return asked;
}

const change = () => screen.getByRole('button', { name: 'Change' });

test('a fixed number becomes sharing the machine', async () => {
  const asked = show(4);
  await screen.findByRole('dialog');
  expect(change()).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('switch', { name: 'Share the machine' }));
  expect(screen.queryByRole('textbox', { name: 'CPUs' })).toBeNull();
  fireEvent.click(change());
  await vi.waitFor(() => {
    expect(asked).toEqual([['/api/manage/cpus', { cpus: 'auto' }]]);
  });
});

test('sharing becomes a number only once one is typed', async () => {
  const asked = show('auto');
  await screen.findByRole('dialog');
  fireEvent.click(screen.getByRole('switch', { name: 'Share the machine' }));
  expect(change()).toHaveProperty('disabled', true);
  fireEvent.change(screen.getByRole('textbox', { name: 'CPUs' }), { target: { value: '6' } });
  fireEvent.click(change());
  await vi.waitFor(() => {
    expect(asked).toEqual([['/api/manage/cpus', { cpus: '6' }]]);
  });
});
