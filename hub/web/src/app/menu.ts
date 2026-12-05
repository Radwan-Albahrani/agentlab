import type { AgentOnline, Nav } from '../api/types';

/** What the host agent is called wherever the hub names it, and what it is. */
export const HOST_AGENT = 'Host agent';
export const HOST_AGENT_NOTE = 'Root on this machine';
export const HOST_AGENT_ABOUT = 'Runs on this machine as root, outside the containers, and manages the cluster.';

/** The two tiers' headings: the host agent's, and the people's container agents' (just "Agents" when there is no
 *  host agent to tell them from). */
export const HOST_GROUP = 'Host';
/** The person's chat-app channels: everyone signed in has the page. */
export const CHANNELS = '/channels';

export const agentsTitle = (menu: Pick<Menu, 'host'>) => (menu.host.length ? 'Container agents' : 'Agents');

type Mark = { icon: string } | { agent: string } | { companionOf: string };

export interface MenuItem {
  to: string;
  label: string;
  short?: string; // the phone bar's label
  mark: Mark;
  exact?: boolean;
  count?: number;
  dot?: boolean; // up / down
  state?: AgentOnline; // an agent's: starting and not answering are neither
  note?: string;
}

export interface Menu {
  main: MenuItem[];
  host: MenuItem[]; // the host agent, its own group above the people's agents (admins only)
  agents: MenuItem[];
  system: MenuItem[];
}

const SYSTEM_ICONS: Record<string, string> = {
  manage: 'agents',
  services: 'layers',
  config: 'sliders',
  storage: 'disk',
  cleanup: 'broom',
  jobs: 'list',
  secrets: 'key',
  notifications: 'bell',
  activity: 'history',
};

export function buildMenu(nav: Nav): Menu {
  const agents: MenuItem[] = [];
  if (nav.allAgents) agents.push({ to: '/agents', label: 'All agents', short: 'Agents', exact: true, mark: { icon: 'agents' } });
  const host: MenuItem[] = nav.agents
    .filter((a) => a.host)
    .map((a) => ({
      to: `/agents/${a.name}`,
      label: HOST_AGENT,
      exact: true,
      mark: { agent: a.name },
      dot: a.state === 'online',
      state: a.state,
    }));
  for (const a of nav.agents.filter((x) => !x.host)) {
    // green only when the agent answers, not when its container merely runs
    agents.push({
      to: `/agents/${a.name}`,
      label: a.name,
      exact: true,
      mark: { agent: a.name },
      dot: a.state === 'online',
      state: a.state,
    });
    for (const c of a.companions) {
      agents.push({
        to: `/agents/${a.name}/${c.name}`,
        label: c.display,
        short: `${a.name} › ${c.display}`,
        mark: { companionOf: a.name },
        count: c.waiting,
        dot: c.live,
      });
    }
  }
  const system: MenuItem[] = nav.system.map((s) => ({
    to: s.path,
    label: s.label,
    mark: { icon: SYSTEM_ICONS[s.key] ?? 'sliders' },
    count: s.count,
    note: s.note,
  }));
  if (nav.display) system.push({ to: '/display', label: 'Display', mark: { icon: 'eye' } });
  const home: MenuItem = { to: '/', label: 'Needs you', exact: true, mark: { icon: 'inbox' }, count: nav.attention };
  const docket: MenuItem = { to: '/docket', label: 'Docket', mark: { icon: 'board' } };
  const channels: MenuItem = { to: CHANNELS, label: 'Channels', mark: { icon: 'chat' } };
  return { main: nav.channels ? [home, docket, channels] : [home, docket], host, agents, system };
}

export const isActive = (item: MenuItem, pathname: string) =>
  item.exact ? pathname === item.to : pathname === item.to || pathname.startsWith(`${item.to}/`);
