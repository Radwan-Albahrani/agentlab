import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { NavigationType, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router';
import { useDecisions } from '../../api/next';
import { useNav, useOverview } from '../../api/queries';
import { chooseNext } from '../../lib/nextHub';
import { useScheme } from '../../theme/mode';
import { SkeletonRows, say, sayError, useKeyboardUp, type BarConfig } from '../ds';
import { BarButton, Bars, Edges, Page, SideNav, Tabs, Toasts, type MoreItem } from '../ds/chrome';
import { BarContext } from '../ds/Screen';
import { HOLD } from '../../lib/decision';
import { ShellContext, type ShellApi } from './context';
import { MACHINE, PLACES, placeOf } from './places';

// what the first paint doesn't show loads at idle, so opening it is still instant
const loadPalette = () => import('./Palette').then((m) => ({ default: m.Palette }));
const loadNewIssue = () => import('./NewIssue').then((m) => ({ default: m.NewIssue }));
const Palette = lazy(loadPalette);
const NewIssue = lazy(loadNewIssue);

const NeedsYou = lazy(() => import('../screens/NeedsYou'));
const Agents = lazy(() => import('../screens/Agents'));
const Agent = lazy(() => import('../screens/Agent'));
const Companions = lazy(() => import('../screens/Companions'));
const Companion = lazy(() => import('../screens/Companion'));
const Channels = lazy(() => import('../screens/Channels'));
const Channel = lazy(() => import('../screens/Channel'));
const Docket = lazy(() => import('../screens/Docket'));
const Issue = lazy(() => import('../screens/Issue'));
const System = lazy(() => import('../screens/System'));
const Design = lazy(() => import('../screens/Design'));
const Missing = lazy(() => import('../screens/Missing'));

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Pulling down past the top of a page on a phone opens the palette, as Spotlight does on the home screen. */
function usePullToSearch(open: () => void) {
  useEffect(() => {
    let from: number | null = null;
    const start = (e: TouchEvent) => {
      from = window.scrollY <= 0 && e.touches.length === 1 ? (e.touches[0]?.clientY ?? null) : null;
    };
    const move = (e: TouchEvent) => {
      if (from === null) return;
      const pulled = (e.touches[0]?.clientY ?? from) - from;
      if (pulled > 96) {
        from = null;
        open();
      } else if (pulled < 0) from = null;
    };
    window.addEventListener('touchstart', start, { passive: true });
    window.addEventListener('touchmove', move, { passive: true });
    return () => {
      window.removeEventListener('touchstart', start);
      window.removeEventListener('touchmove', move);
    };
  }, [open]);
}

/** A new page fades up into place (a WAAPI animation on the compositor: it never holds a tap the way a view transition does). */
function usePageEntry(page: React.RefObject<HTMLElement | null>) {
  const { pathname } = useLocation();
  const how = useNavigationType();
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (how !== NavigationType.Pop) window.scrollTo(0, 0);
    if (!still())
      page.current?.animate(
        [
          { opacity: 0.5, transform: 'translateY(8px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 220, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1)' },
      );
  }, [pathname, how, page]);
}

export function Shell() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const nav = useNav().data;
  const waiting = useOverview().data?.needs?.reduce((n, x) => n + x.count, 0) ?? nav?.attention ?? 0;
  const [scheme, toggleScheme] = useScheme();
  const [bar, setBar] = useState<BarConfig>({ title: '' });
  const largeTitle = useRef<HTMLHeadingElement>(null);
  const page = useRef<HTMLElement>(null);
  const [palette, setPalette] = useState(false);
  const [issue, setIssue] = useState<{ open: boolean; title: string }>({ open: false, title: '' });
  const [ownSheet, setOwnSheet] = useState(false);
  const keyboard = useKeyboardUp();

  const decisions = useDecisions(
    useCallback((text, _a, undo) => say(text, { undo, for: HOLD, id: `decision ${_a.d.id}` }), []),
    useCallback((why: string) => sayError(why), []),
  );
  const openPalette = useCallback(() => {
    setPalette(true);
  }, []);
  const newIssue = useCallback((title = '') => {
    setIssue({ open: true, title });
  }, []);
  const shell = useMemo<ShellApi>(
    () => ({ openPalette, newIssue, decisions, sheetUp: setOwnSheet }),
    [openPalette, newIssue, decisions],
  );

  usePullToSearch(openPalette);
  usePageEntry(page);
  // mounted from the first open on (they animate closed), fetched once the first page has painted
  const [used, setUsed] = useState({ palette: false, issue: false });
  if ((palette && !used.palette) || (issue.open && !used.issue))
    setUsed({ palette: used.palette || palette, issue: used.issue || issue.open });
  useEffect(() => {
    const fetchRest = () => void Promise.all([loadPalette(), loadNewIssue()]);
    // Safari has no requestIdleCallback: a timer after the first paint does there
    if (typeof requestIdleCallback !== 'function') {
      const timer = setTimeout(fetchRest, 1500);
      return () => {
        clearTimeout(timer);
      };
    }
    const id = requestIdleCallback(fetchRest, { timeout: 3000 });
    return () => {
      cancelIdleCallback(id);
    };
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((o) => !o);
      }
    };
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', key);
    };
  }, []);

  const slot = useMemo(() => ({ set: setBar, largeTitle }), []);
  const places = PLACES.map((p) => (p.value === 'needs' ? { ...p, badge: waiting } : p));
  const more: MoreItem[] = [
    ...MACHINE.map((m) => ({ label: m.label, icon: m.icon, onSelect: () => void navigate(m.to) })),
    {
      label: scheme === 'dark' ? 'Light appearance' : 'Dark appearance',
      icon: scheme === 'dark' ? 'sun' : 'moon',
      onSelect: toggleScheme,
    },
    {
      label: 'Classic hub',
      icon: 'back',
      onSelect: () => {
        chooseNext(false);
      },
    },
  ];
  const compose = () => {
    newIssue();
  };
  const actions =
    bar.actions ?? (bar.back ? undefined : <BarButton icon="plus" label="New issue" perf="open-sheet" onClick={compose} />);

  return (
    <ShellContext.Provider value={shell}>
      <BarContext.Provider value={slot}>
        <Bars
          title={bar.title}
          back={bar.back?.label}
          onBack={() => void navigate(bar.back?.to ?? '/next')}
          actions={actions}
          more={more}
          largeTitle={largeTitle}
        />
        <SideNav places={places} machine={MACHINE} value={placeOf(pathname)} onSearch={openPalette} />
        <Page pageRef={page}>
          <Suspense fallback={<SkeletonRows count={6} />}>
            <Routes>
              <Route path="/next" element={<NeedsYou />} />
              <Route path="/next/agents" element={<Agents />} />
              <Route path="/next/agents/:name" element={<Agent />} />
              <Route path="/next/companions" element={<Companions />} />
              <Route path="/next/companions/:name" element={<Companion />} />
              <Route path="/next/channels" element={<Channels />} />
              <Route path="/next/channels/:companion/:app" element={<Channel />} />
              <Route path="/next/docket" element={<Docket />} />
              <Route path="/next/docket/:ref" element={<Issue />} />
              <Route path="/next/system" element={<System />} />
              <Route path="/next/design" element={<Design />} />
              <Route path="*" element={<Missing />} />
            </Routes>
          </Suspense>
        </Page>
        <Edges />
        <Tabs
          places={places}
          value={placeOf(pathname)}
          away={keyboard || issue.open || palette || ownSheet}
          onChange={(v) => {
            const to = PLACES.find((p) => p.value === v)?.to;
            if (to) void navigate(to);
          }}
          onSearch={openPalette}
        />
        <Suspense>
          {used.palette && <Palette open={palette} onOpenChange={setPalette} decisions={decisions} onNewIssue={newIssue} />}
          {used.issue && (
            <NewIssue
              open={issue.open}
              title={issue.title}
              onOpenChange={(open) => {
                setIssue((x) => ({ ...x, open }));
              }}
            />
          )}
        </Suspense>
        <Toasts />
      </BarContext.Provider>
    </ShellContext.Provider>
  );
}
