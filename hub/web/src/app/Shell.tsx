import * as stylex from '@stylexjs/stylex';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useNav, useNowBoard } from '../api/queries';
import { useNewVersion } from '../lib/newVersion';
import { useWide } from '../lib/useMedia';
import { useNow } from '../lib/useNow';
import { setAgentColors, setHostAgent } from '../theme/hues';
import { useScheme, useSolidSurfaces } from '../theme/mode';
import { space } from '../theme/tokens.stylex';
import { backdropMark, DeskBar, MoreCircle, PhoneBar, ScrollEdges, SectionTabs, type Back } from '../ui/chrome';
import { Appear } from '../ui/motion';
import { Pill } from '../ui/status';
import { buildMenu } from './menu';
import { usePageActions, usePageTitle } from './pageTitle';
import { SiteSearch } from './Palette';
import { parentOf, SECTION_ROOT, sectionOf, sections, SYSTEM, type SectionKey } from './sections';
import { Sidebar } from './Sidebar';
import { usePresentingSwitch } from './usePresentingSwitch';

const styles = stylex.create({
  // the page runs under the glass: under the bar and the large title on a phone, beside the floating sidebar wide
  main: {
    minWidth: 0,
    minHeight: '100dvh',
    paddingTop: 'calc(env(safe-area-inset-top) + 64px)',
    // room to scroll the last card clear of Safari's own bottom bar and the floating search
    paddingBottom: 'calc(env(safe-area-inset-bottom) + 120px)',
    paddingInline: `max(${space.xxl}, env(safe-area-inset-left))`,
  },
  mainWide: { paddingTop: 76, paddingBottom: space.giant, paddingLeft: 280, paddingRight: space.giant },
  // keyed by the page (Appear): each page change eases in
  inner: { maxWidth: 1280, marginInline: 'auto', display: 'grid', gap: space.huge },
  // a phone has no status line: losing the hub shows here, under the bar
  lost: {
    position: 'fixed',
    zIndex: 21,
    top: 'calc(env(safe-area-inset-top) + 62px)',
    insetInline: 0,
    display: 'flex',
    justifyContent: 'center',
    pointerEvents: 'none',
  },
});

/** Whether the page still hears from the hub, and what it would say on a status line. */
function useConnection() {
  const nav = useNav();
  const agents = useNowBoard().data?.agents ?? [];
  const now = useNow(10_000);
  const lost = nav.isError || (nav.dataUpdatedAt > 0 && now * 1000 - nav.dataUpdatedAt > 90_000);
  const running = agents.reduce((n, a) => n + a.running + a.background, 0);
  const needs = nav.data?.attention ?? 0;
  // chats, not Docket issues: a board says itself how many of its issues an agent is running
  const chats = `${running} chat${running === 1 ? '' : 's'} running`;
  const line = lost ? 'Reconnecting…' : `Live · ${chats} · ${needs} need${needs === 1 ? 's' : ''} you`;
  return { lost, line };
}

export function Shell({ children }: { children: ReactNode }) {
  const { data: nav } = useNav();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const wide = useWide();
  const onLogo = usePresentingSwitch();
  const title = usePageTitle();
  const pageActions = usePageActions();
  const [scheme, toggleScheme] = useScheme();
  const [solid, setSolid] = useSolidSurfaces();
  const { lost, line } = useConnection();
  useNewVersion();
  setHostAgent(nav?.agents.find((a) => a.host)?.name);
  const hues = setAgentColors(nav?.colors); // must run before children render
  const menu = nav ? buildMenu(nav) : { main: [], host: [], agents: [], system: [] };

  // the page's own h1 is the large title the phone's bar collapses as you scroll
  // a page that loads first draws its h1 later: the page is watched for it
  const large = useRef<HTMLElement | null>(null);
  const page = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const find = () => {
      const h1 = page.current?.querySelector<HTMLElement>('h1') ?? null;
      if (h1 === large.current) return;
      large.current = h1;
      // the bar looks at the large title as the page scrolls or resizes: a new page's title has come
      dispatchEvent(new Event('resize'));
    };
    find();
    const watch = new MutationObserver(find);
    if (page.current) watch.observe(page.current, { childList: true, subtree: true });
    return () => {
      watch.disconnect();
    };
  }, []);

  const section = sectionOf(pathname);
  const parent = parentOf(pathname);
  const back: Back | undefined = parent
    ? {
        label: parent.label,
        onBack: () => {
          void navigate(parent.to);
        },
      }
    : undefined;
  const all = sections(menu);
  const goTo = (key: string) => {
    void navigate(SECTION_ROOT[key as SectionKey]);
  };
  const more = (
    <MoreCircle
      size={wide ? 'md' : undefined}
      page={pageActions}
      places={
        wide
          ? []
          : [
              {
                label: SYSTEM.label,
                icon: SYSTEM.icon,
                onSelect: () => {
                  void navigate(SYSTEM.to);
                },
              },
            ]
      }
      look={[
        { label: 'Dark', checked: scheme === 'dark', onChange: toggleScheme },
        { label: 'Solid surfaces', checked: solid, onChange: setSolid },
      ]}
    />
  );

  return (
    <>
      {wide && <Sidebar menu={menu} onLogo={onLogo} />}
      <main ref={page} {...backdropMark} {...stylex.props(styles.main, wide && styles.mainWide)}>
        <Appear key={pathname}>
          {/* a page starts before the menu, in its agents' fallback colours; drawn again if the menu's differ */}
          <div key={hues} {...stylex.props(styles.inner)}>
            {children}
          </div>
        </Appear>
      </main>
      <ScrollEdges foot={!wide} />
      {wide ? (
        <DeskBar back={back} title={title} subtitle={line} search={<SiteSearch menu={menu} phone={false} />} more={more} />
      ) : (
        <>
          <PhoneBar back={back} title={title} more={more} largeTitle={large} />
          {lost && (
            <output {...stylex.props(styles.lost)}>
              <Pill tone="warn" dot>
                Reconnecting…
              </Pill>
            </output>
          )}
          {/* the tab bar along the foot, in a Safari tab too (above Safari's own bar), and the search circle after it */}
          <SiteSearch menu={menu} phone tabs={<SectionTabs sections={all} value={section} onChange={goTo} />} />
        </>
      )}
    </>
  );
}
