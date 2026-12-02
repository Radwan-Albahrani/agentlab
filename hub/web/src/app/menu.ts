import type { AgentOnline, Nav } from '../api/types';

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
  agents: MenuItem[];
  system: MenuItem[];
}

const SYSTEM_ICONS: Record<string, string> = {
  manage: 'agents',
  services: 'layers',
  config: 'sliders',
  storage: 'disk',
  secrets: 'key',
  notifications: 'bell',
  activity: 'history',
};

export function buildMenu(nav: Nav): Menu {
  const agents: MenuItem[] = [];
  if (nav.allAgents) agents.push({ to: '/agents', label: 'All agents', short: 'Agents', exact: true, mark: { icon: 'agents' } });
  for (const a of nav.agents) {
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
  return { main: [home], agents, system };
}

export const isActive = (item: MenuItem, pathname: string) =>
  item.exact ? pathname === item.to : pathname === item.to || pathname.startsWith(`${item.to}/`);
