import { fireEvent, render, screen } from '@testing-library/react';
import { AccessPerson, projectDetail } from '@/features/companions/screens/accessPerson';
import { ApiProvider } from '@/shared/api/provider';
import { AskProvider } from '@agentlab/ui';
import type { ProjectChoices } from '@agentlab/core/hub-companions';

const PROJECTS = [{ root: '/workspace/shop', title: 'Shop' }];
const choices = (root?: string): ProjectChoices => ({ projects: PROJECTS, people: root ? { U1: root } : {} });

function open(answer: ProjectChoices) {
  const posted: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posted.push(JSON.parse(init.body as string));
      return Promise.resolve(Response.json(init?.method === 'POST' ? { message: 'Done.' } : answer));
    }),
  );
  render(
    <ApiProvider>
      <AskProvider>
        <AccessPerson
          companion="leafy"
          person={{ id: 'U1', name: 'Sam' }}
          onClose={vi.fn<() => void>()}
          onRemove={vi.fn<() => void>()}
        />
      </AskProvider>
    </ApiProvider>,
  );
  return posted;
}

describe("a person's project on their sheet", () => {
  it('automatic, until one is picked', async () => {
    const posted = open(choices());
    fireEvent.click(await screen.findByRole('button', { name: /Project.*Automatic/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Shop' }));
    await vi.waitFor(() => {
      expect(posted).toEqual([{ person: 'U1', project: '/workspace/shop' }]);
    });
  });

  it('a set one says where new chats open, and Automatic takes it back', async () => {
    const posted = open(choices('/workspace/shop'));
    fireEvent.click(await screen.findByRole('button', { name: /Project.*Shop/ }));
    expect(screen.getByText('New chats from Sam open here.')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Automatic' }));
    await vi.waitFor(() => {
      expect(posted).toEqual([{ person: 'U1', project: 'auto' }]);
    });
  });

  it('a gone one says so and what to do', async () => {
    open(choices('/workspace/old'));
    await expect(screen.findByText(/^Pick another: theirs is gone from T3/)).resolves.toBeTruthy();
    expect(projectDetail(choices('/workspace/old'), 'U1')).toBe('Project gone: pick another');
  });

  it('nothing to pick from says why', async () => {
    open({ projects: [], people: {} });
    await expect(screen.findByText('No work projects yet: add one in T3.')).resolves.toBeTruthy();
    open({ projects: [], people: {}, problem: 'leafy is not reachable right now.' });
    await expect(screen.findByText('leafy is not reachable right now.')).resolves.toBeTruthy();
  });
});
