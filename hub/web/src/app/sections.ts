import type { Section } from '../ui/chrome';
import { capitalize } from '../lib/format';
import { isHostAgent } from '../theme/hues';
import { CHANNELS, HOST_AGENT, type Menu } from './menu';

/** The phone's five jobs, each a section with a first page. The tab bar along the foot holds the first four, as iOS
 * holds four tabs beside its search; System, the machine's settings, opens from the bar's ••• menu. */
export type SectionKey = 'needs' | 'docket' | 'agents' | 'companions' | 'system';

/** The sections the tab bar holds. */
export const TABS: SectionKey[] = ['needs', 'docket', 'agents', 'companions'];

export const SECTION_ROOT: Record<SectionKey, string> = {
  needs: '/',
  docket: '/docket',
  agents: '/agents',
  companions: '/companions',
  system: '/system',
};

const LABEL: Record<SectionKey, string> = {
  needs: 'Needs you',
  docket: 'Docket',
  agents: 'Agents',
  companions: 'Companions',
  system: 'System',
};
const ICON: Record<SectionKey, string> = {
  needs: 'inbox',
  docket: 'board',
  agents: 'agents',
  companions: 'bot',
  system: 'disk',
};

/** System, as the ••• menu offers it on a phone. */
export const SYSTEM = { label: LABEL.system, icon: ICON.system, to: SECTION_ROOT.system };

// a companion's pushed pages (/agents/<agent>/<companion>/<kind>/…) and the list each sits in
const COMPANION_PAGE_PARENT: Record<string, { hash: string; label: string }> = {
  cases: { hash: 'cases', label: 'Cases' },
  settings: { hash: 'settings', label: 'Settings' },
};

// an agent's own pages (its sign-ins and first setup) sit under it, not among its companions
const AGENT_PAGES = new Set(['accounts', 'onboarding']);

export function sectionOf(pathname: string): SectionKey {
  if (pathname === '/' || pathname === '/status') return 'needs';
  const [, top, , child] = pathname.split('/');
  if (top === 'docket') return 'docket';
  if (top === 'companions' || top === 'channels' || (top === 'agents' && child && !AGENT_PAGES.has(child))) return 'companions';
  if (top === 'agents') return 'agents';
  return 'system';
}

export const isSectionRoot = (pathname: string) => Object.values(SECTION_ROOT).includes(pathname);

/** Where Back goes from a page: the page it sits under, named. Nothing on a section's first page. */
export function parentOf(pathname: string): { to: string; label: string } | null {
  // Docket's boards and issues are one page: it switches boards itself and its issue has its own Back
  if (isSectionRoot(pathname) || sectionOf(pathname) === 'docket') return null;
  const parts = pathname.split('/').filter(Boolean);
  const section = sectionOf(pathname);
  if (section === 'agents' && parts.length > 2)
    return { to: `/${parts[0]}/${parts[1]}`, label: isHostAgent(parts[1]) ? HOST_AGENT : (parts[1] ?? 'Agent') };
  // a companion's own pages go back to the list they were opened from
  if (parts[0] === 'agents' && parts.length > 3) {
    const page = `/${parts.slice(0, 3).join('/')}`;
    const from = COMPANION_PAGE_PARENT[parts[3] ?? ''];
    return from ? { to: `${page}#${from.hash}`, label: from.label } : { to: page, label: capitalize(parts[2] ?? '') };
  }
  if (parts[0] === 'config' && parts.length > 1) return { to: '/config', label: 'Configs' };
  if (parts[0] === 'channels' && parts.length > 1) return { to: CHANNELS, label: 'Channels' };
  return { to: SECTION_ROOT[section], label: LABEL[section] };
}

/** The tab bar's sections with what waits in each: needs you counts the hub's one number, agents the ones not there,
 * companions their asks. */
export function sections(menu: Menu): Section[] {
  const companions = menu.agents.filter((i) => 'companionOf' in i.mark).reduce((n, i) => n + (i.count ?? 0), 0);
  // agents: those offline or not answering (one starting is on its way)
  const down = [...menu.host, ...menu.agents].filter((i) => i.state === 'offline' || i.state === 'not answering').length;
  const count: Partial<Record<SectionKey, number>> = {
    needs: menu.main[0]?.count,
    agents: down || undefined,
    companions,
  };
  return TABS.map((key) => ({
    value: key,
    label: LABEL[key],
    icon: ICON[key],
    count: count[key],
  }));
}
