import type { Nav } from '../api/types';
import { agentsTitle, buildMenu, CHANNELS, HOST_AGENT } from './menu';
import { parentOf, sectionOf, sections } from './sections';

const agent = (name: string, extra: Partial<Nav['agents'][number]> = {}): Nav['agents'][number] => ({
  name,
  up: true,
  state: 'online',
  mine: true,
  companions: [],
  ...extra,
});

const nav = (agents: Nav['agents']): Nav => ({
  attention: 0,
  agents,
  allAgents: true,
  channels: true,
  system: [],
  display: false,
});

test('the host agent is its own group above the people’s agents, named for what it is', () => {
  const menu = buildMenu(nav([agent('admin'), agent('host', { host: true, state: 'not answering' })]));
  expect(menu.host.map((i) => [i.to, i.label])).toEqual([['/agents/host', HOST_AGENT]]);
  expect(menu.agents.map((i) => i.to)).toEqual(['/agents', '/agents/admin']);
  // a host agent that is down still counts on the Agents tab
  expect(sections(menu).find((s) => s.value === 'agents')?.count).toBe(1);
});

test('without a host agent (or for someone who is not an admin) there is no host group', () => {
  expect(buildMenu(nav([agent('sara')])).host).toEqual([]);
});

test('with a host agent the people’s agents are headed as the container tier; without one, just Agents', () => {
  expect(agentsTitle(buildMenu(nav([agent('admin'), agent('host', { host: true })])))).toBe('Container agents');
  expect(agentsTitle(buildMenu(nav([agent('sara')])))).toBe('Agents');
});

test('everyone has Channels, a page of the Companions section whose channel pages go back to it', () => {
  expect(buildMenu(nav([agent('sara')])).main.map((i) => i.to)).toContain(CHANNELS);
  expect(sectionOf('/channels/work')).toBe('companions');
  expect(parentOf('/channels/work')).toEqual({ to: CHANNELS, label: 'Channels' });
  expect(parentOf(CHANNELS)).toEqual({ to: '/companions', label: 'Companions' });
});
