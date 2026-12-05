import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useFound, useNowBoard } from '../api/queries';
import type { Found } from '../api/types';
import { isHostAgent } from '../theme/hues';
import { useScheme } from '../theme/mode';
import { Icon } from '../ui/Icon';
import { Search, type SearchEntry } from '../ui/Search';
import { Badge } from '../ui/status';
import { HOST_AGENT, HOST_AGENT_NOTE, type Menu } from './menu';

interface Command extends SearchEntry {
  run: () => void;
  found?: boolean; // the server matched it: shown as it came, never ranked out
}

// a companion's settings pages, so "routing" or "who can use" finds them (companion/CompanionSettings PAGES)
const SETTINGS: [string, string][] = [
  ['channels', 'Channels'],
  ['routing', 'Notifications & routing'],
  ['instructions', 'Instructions'],
  ['reviews', 'Pull request reviews'],
  ['connection', 'Connection'],
  ['diagnostics', 'Diagnostics · health and logs'],
];

const FOUND_ICON: Record<Found['kind'], string> = { Case: 'chat', Task: 'log', Person: 'agents', 'Pull request': 'pr' };

// what was opened from search lately, newest first: shown before anything is typed
const RECENT = 'hub.search.recent';
type Recent = Pick<Found, 'kind' | 'label' | 'hint' | 'to'>;

function readRecent(): Recent[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(RECENT) ?? '[]');
    return Array.isArray(list) ? (list as Recent[]).slice(0, 5) : [];
  } catch {
    return [];
  }
}

function remember(r: Recent) {
  try {
    localStorage.setItem(RECENT, JSON.stringify([r, ...readRecent().filter((x) => x.to !== r.to)].slice(0, 5)));
  } catch {
    // private mode: no recents
  }
}

/** Fuzzy: every typed character in order; earlier, tighter and word-start matches score higher. */
export function score(query: string, label: string): number {
  const q = query.toLowerCase().replace(/\s+/g, '');
  const l = label.toLowerCase();
  if (!q) return 1;
  let at = -1;
  let total = 0;
  for (const ch of q) {
    const next = l.indexOf(ch, at + 1);
    if (next === -1) return 0;
    total += next === at + 1 ? 3 : next === 0 || l[next - 1] === ' ' ? 2 : 1;
    at = next;
  }
  return total + (l.startsWith(q) ? 5 : 0) - at / 100;
}

function rank(commands: Command[], query: string): Command[] {
  if (!query.trim()) return commands.filter((c) => !c.found);
  // letters scattered across a long title score about 1 each: keep only tighter matches
  const enough = query.replace(/\s+/g, '').length * 1.5;
  const pages = commands
    .filter((c) => !c.found && c.group !== 'Recent')
    .map((c) => ({ c, s: Math.max(score(query, c.label), score(query, `${c.hint ?? ''} ${c.label}`) - 1) }))
    .filter((x) => x.s >= enough)
    .toSorted((a, b) => b.s - a.s)
    .map((x) => x.c);
  // pages first, then what the server found, by kind
  return [...pages, ...commands.filter((c) => c.found)];
}

const external = (url: string) => () => window.open(url, '_blank', 'noopener');
const badge = (agent: string) => <Badge name={agent} size="sm" />;
const icon = (name: string) => <Icon name={name} size={16} />;

function useCommands(menu: Menu, query: string): Command[] {
  const navigate = useNavigate();
  const now = useNowBoard().data?.agents ?? [];
  const found = useFound(query).data?.results ?? [];
  const [scheme, toggle] = useScheme();
  const out: Command[] = [];
  const go = (to: string) => () => {
    void navigate(to);
  };
  const open = (r: Recent) => () => {
    remember(r);
    void navigate(r.to);
  };
  for (const r of readRecent())
    out.push({
      id: `recent-${r.to}`,
      group: 'Recent',
      label: r.label,
      hint: r.kind,
      icon: icon(FOUND_ICON[r.kind]),
      run: open(r),
    });
  for (const r of found)
    out.push({
      id: `found-${r.to}`,
      group: r.kind,
      label: r.label,
      hint: r.hint,
      icon: icon(FOUND_ICON[r.kind]),
      run: open(r),
      found: true,
    });
  // each companion's settings pages
  for (const i of menu.agents.filter((m) => 'companionOf' in m.mark))
    for (const [page, title] of SETTINGS)
      out.push({
        id: `set-${i.to}-${page}`,
        group: 'Settings',
        label: title,
        hint: i.short ?? i.label,
        icon: icon('sliders'),
        run: go(`${i.to}/settings/${page}`),
      });
  const host = new Set(menu.host.map((i) => i.to));
  for (const i of [...menu.main, ...menu.host, ...menu.agents, ...menu.system]) {
    const m = i.mark;
    const agent = 'agent' in m ? m.agent : undefined;
    const name = 'icon' in m ? m.icon : 'companionOf' in m ? 'bot' : undefined;
    out.push({
      id: `go-${i.to}`,
      group: 'Go to',
      label: i.short ?? i.label,
      // the tier, found by "host" or "container" too
      hint: agent && (host.has(i.to) ? HOST_AGENT_NOTE : menu.host.length ? 'Container agent' : undefined),
      icon: agent && !name ? badge(agent) : icon(name ?? 'arrow'),
      hue: agent,
      run: go(i.to),
    });
  }
  for (const a of now)
    out.push({
      id: `chat-${a.name}`,
      group: 'Open',
      label: `${isHostAgent(a.name) ? HOST_AGENT : a.name} chat`,
      icon: icon('chat'),
      run: external(a.chat),
    });
  out.push({
    id: 'theme',
    group: 'Actions',
    label: `Switch to ${scheme === 'dark' ? 'light' : 'dark'} theme`,
    icon: icon(scheme === 'dark' ? 'sun' : 'moon'),
    run: toggle,
  });
  return out;
}

const typing = (e: globalThis.KeyboardEvent) => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));
};

// "/" belongs to a page's own search box when it has one (ui/inputs SearchInput)
const pageSearch = () => !!document.querySelector('main input[type="search"]');

/** Search over every page, agent and action; Ctrl/⌘+K (or / when not typing) puts the cursor in it. */
export function SiteSearch({ menu, phone, tabs }: { menu: Menu; phone: boolean; tabs?: ReactNode }) {
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  // asked once typing pauses
  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(typed.trim());
    }, 200);
    return () => {
      clearTimeout(t);
    };
  }, [typed]);
  const commands = useCommands(menu, query);
  const [focusOn, setFocusOn] = useState(0);
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.key === 'k' && (e.metaKey || e.ctrlKey)) || (e.key === '/' && !typing(e) && !pageSearch())) {
        e.preventDefault();
        setFocusOn((n) => n + 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  return (
    <Search
      entries={commands}
      rank={rank}
      onRun={(c) => {
        c.run();
      }}
      phone={phone}
      focusOn={focusOn}
      tabs={tabs}
      onQuery={setTyped}
    />
  );
}
