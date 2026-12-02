import type { Section } from '../ui/chrome';
import type { Menu } from './menu';

/** The phone's four jobs, each a section with a first page: the tab bar along the foot switches between them, and so does the large title's menu. */
export type SectionKey = 'needs' | 'agents' | 'companions' | 'system';

export const SECTION_ROOT: Record<SectionKey, string> = {
  needs: '/',
  agents: '/agents',
  companions: '/companions',
  system: '/system',
};

const LABEL: Record<SectionKey, string> = { needs: 'Needs you', agents: 'Agents', companions: 'Companions', system: 'System' };
const ICON: Record<SectionKey, string> = { needs: 'inbox', agents: 'agents', companions: 'bot', system: 'sliders' };

// an agent's own pages (its sign-ins and first setup) sit under it, not among its companions
const AGENT_PAGES = new Set(['accounts', 'onboarding']);

export function sectionOf(pathname: string): SectionKey {
  if (pathname === '/') return 'needs';
  const [, top, , child] = pathname.split('/');
  if (top === 'companions' || (top === 'agents' && child && !AGENT_PAGES.has(child))) return 'companions';
  if (top === 'agents') return 'agents';
  return 'system';
}

export const isSectionRoot = (pathname: string) => Object.values(SECTION_ROOT).includes(pathname);

/** Where Back goes from a page: the page it sits under, named. Nothing on a section's first page. */
export function parentOf(pathname: string): { to: string; label: string } | null {
  if (isSectionRoot(pathname)) return null;
  const parts = pathname.split('/').filter(Boolean);
  const section = sectionOf(pathname);
  if (section === 'agents' && parts.length > 2) return { to: `/${parts[0]}/${parts[1]}`, label: parts[1] ?? 'Agent' };
  if (parts[0] === 'config' && parts.length > 1) return { to: '/config', label: 'Configs' };
  return { to: SECTION_ROOT[section], label: LABEL[section] };
}

/** The sections with what waits in each: needs you counts the hub's one number, companions their asks. */
export function sections(menu: Menu): Section[] {
  const companions = menu.agents.filter((i) => 'companionOf' in i.mark).reduce((n, i) => n + (i.count ?? 0), 0);
  const count: Record<SectionKey, number | undefined> = {
    needs: menu.main[0]?.count,
    agents: undefined,
    companions,
    system: undefined,
  };
  return (Object.keys(SECTION_ROOT) as SectionKey[]).map((key) => ({
    value: key,
    label: LABEL[key],
    icon: ICON[key],
    count: count[key],
  }));
}
