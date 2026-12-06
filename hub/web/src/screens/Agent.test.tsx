import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ApiProvider } from '../api/provider';
import type { AgentPage, Nav } from '../api/types';
import { AskProvider } from '../ds';
import Agent from './Agent';
import Agents from './Agents';
import System from './System';

const nav: Nav = {
  attention: 0,
  agents: [
    { name: 'host', up: true, state: 'online', mine: true, host: true, companions: [] },
    { name: 'sara', up: true, state: 'online', mine: true, companions: [] },
    { name: 'lab', up: false, state: 'offline', mine: false, companions: [] },
  ],
  allAgents: true,
  channels: true,
  system: [
    { key: 'jobs', path: '/jobs', label: 'Jobs' },
    { key: 'config', path: '/config', label: 'Configs' },
  ],
  display: true,
};

const hostPage: AgentPage = {
  agent: {
    name: 'host',
    online: true,
    state: 'online',
    mine: true,
    host: true,
    onboarded: true,
    accounts: [{ key: 'claude', label: 'Claude', signedIn: true, active: true, detail: '' }],
    links: { chat: 'http://box.example.com:7181/' },
    resources: { usedMB: 2048, limitMB: 65_536, running: [], waiting: [], paused: 0 },
  },
  up: true,
  companions: [],
  disk: null,
  owner: 'admin@example.com',
  mine: true,
};

const card = (name: string, online: boolean, extra: object = {}) => ({
  name,
  online,
  state: online ? 'online' : 'offline',
  ...extra,
});

// what the hub answers for each read these screens make
const answers: Record<string, unknown> = {
  '/api/nav': nav,
  '/api/now': { agents: [] },
  '/api/agents/host': hostPage,
  '/api/agents/host/devices': { devices: [] },
  '/api/agents/host/nudges': { nudges: [] },
  '/api/agents': {
    agents: [
      card('host', true, { host: true, mine: true, links: { chat: 'http://box.example.com:7181/' } }),
      card('sara', true, { mine: true }),
      card('lab', false, { mine: false }),
    ],
  },
  '/api/overview': {
    tiles: {
      agents: { online: 1, total: 2, link: true, off: [{ name: 'lab', state: 'offline' }] },
      host: { state: 'online' },
    },
    stacks: { rows: [] },
  },
};

function show(path: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const body = answers[new URL(url, 'http://hub.example.com').pathname];
      return Promise.resolve(body === undefined ? Response.json({}, { status: 404 }) : Response.json(body));
    }),
  );
  render(
    <ApiProvider>
      <AskProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/agents" element={<Agents />} />
            <Route path="/agents/:name" element={<Agent />} />
            <Route path="/system" element={<System />} />
          </Routes>
        </MemoryRouter>
      </AskProvider>
    </ApiProvider>,
  );
}

describe('the host agent', () => {
  it('has a page of its own: chat and pair, admins only, and none of a container agent’s parts', async () => {
    show('/agents/host');
    await expect(screen.findByText('Admins only · on this machine')).resolves.toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Host agent' })).toBeTruthy();
    const open = screen.getByRole('navigation', { name: 'Open' });
    expect(
      within(open)
        .getAllByRole('link')
        .map((l) => l.textContent),
    ).toEqual(['Chat', 'Pair']);
    for (const gone of ['Terminal', 'Files', 'Browser', 'Companions', 'Containers', 'Docket', 'Config'])
      expect(screen.queryByText(gone)).toBeNull();
    await expect(screen.findByText('Its chats’ restarts')).resolves.toBeTruthy();
    expect(screen.getByText(/^[\d.]+ of 64 GB of this machine$/)).toBeTruthy();
    expect(screen.getByText('[host_agent] in cluster.toml')).toBeTruthy();
    expect(screen.getByRole('link', { name: /^Jobs/ }).getAttribute('href')).toBe('/jobs?where=agent%3Ahost');
    expect(document.querySelector('[data-mark="host"]')).not.toBeNull();
  });

  it('is a card above the people’s agents on Agents, and never counted among them', async () => {
    show('/agents');
    const host = await screen.findByRole('region', { name: 'Host agent' });
    expect(within(host).getByText('Root on this machine · manages agentlab')).toBeTruthy();
    expect(within(host).getByRole('link', { name: /Chat/ }).getAttribute('href')).toBe('http://box.example.com:7181/');
    expect(screen.getByText('1 of 2 agents online')).toBeTruthy();
    expect(screen.queryByText('Host')).toBeNull();
    expect(screen.queryByText('host')).toBeNull();
  });

  it('sits at the top of System, outside the agents’ count', async () => {
    show('/system');
    await expect(screen.findByRole('region', { name: 'Host agent' })).resolves.toBeTruthy();
    await expect(screen.findByText('1 of 2')).resolves.toBeTruthy();
  });
});
