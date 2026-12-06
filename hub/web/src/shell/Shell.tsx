import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Navigate, NavigationType, Route, Routes, useLocation, useNavigate, useNavigationType, useParams } from 'react-router';
import { useDecisions } from '../api/actions';
import { useNav, useOverview } from '../api/queries';
import { HOLD } from '../lib/decision';
import { useNewVersion, type Offer } from '../lib/newVersion';
import { useNow } from '../lib/useNow';
import { usePresentingSwitch } from '../api/usePresentingSwitch';
import { useScheme } from '../ds/mode';
import { FeedbackBridge } from './feedback';
import { AgentHues, AgentMark, AskProvider, LivePin, SkeletonRows, say, sayError, useKeyboardUp, type BarConfig } from '../ds';
import { BarButton, Bars, Edges, Page, Reconnecting, SideNav, Tabs, Toasts, type MoreItem } from '../ds/chrome';
import { BarContext } from '../ds/Screen';
import { useLive } from '../screens/live';
import type { IssuePreset } from '../lib/docket';
import { ShellContext, type PageFoot, type ShellApi } from './context';
import { LogsProvider } from './logs';
import { MACHINE, PLACES, placeOf } from './places';

// what the first paint doesn't show loads at idle, so opening it is still instant
const loadPalette = () => import('./Palette').then((m) => ({ default: m.Palette }));
const loadNewIssue = () => import('./NewIssue').then((m) => ({ default: m.NewIssue }));
const Palette = lazy(loadPalette);
const NewIssue = lazy(loadNewIssue);

const NeedsYou = lazy(() => import('../screens/NeedsYou'));
const Agents = lazy(() => import('../screens/Agents'));
const Agent = lazy(() => import('../screens/Agent'));
const Accounts = lazy(() => import('../screens/Accounts'));
const Onboarding = lazy(() => import('../screens/Onboarding'));
const Companions = lazy(() => import('../screens/Companions'));
const Companion = lazy(() => import('../screens/Companion'));
const Channels = lazy(() => import('../screens/Channels'));
const Channel = lazy(() => import('../screens/Channel'));
const ChannelPage = lazy(() => import('../screens/ChannelPage'));
const Docket = lazy(() => import('../screens/docket/Board'));
const DocketSettings = lazy(() => import('../screens/docket/Settings'));
const System = lazy(() => import('../screens/System'));
const Activity = lazy(() => import('../screens/Activity'));
const Manage = lazy(() => import('../screens/Manage'));
const Services = lazy(() => import('../screens/Services'));
const Configs = lazy(() => import('../screens/Configs'));
const ConfigFile = lazy(() => import('../screens/Configs').then((m) => ({ default: m.ConfigFile })));
const Storage = lazy(() => import('../screens/Storage'));
const Cleanup = lazy(() => import('../screens/Cleanup'));
const Jobs = lazy(() => import('../screens/Jobs'));
const Secrets = lazy(() => import('../screens/Secrets'));
const Notifications = lazy(() => import('../screens/Notifications'));
const Display = lazy(() => import('../screens/Display'));
const Design = lazy(() => import('../screens/Design'));
const Missing = lazy(() => import('../screens/Missing'));

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const LOST_MS = 90_000;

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

/** Moves to `to` with the address's query and hash kept: links from pushes and older bookmarks. */
function Moved({ to }: { to: string }) {
  const { search, hash } = useLocation();
  return <Navigate replace to={`${to}${search}${hash}`} />;
}

/** A companion's page under its agent (`/agents/:profile/:name/...`), as pushes and older links address it. */
function CompanionMoved() {
  const { name = '', '*': rest = '' } = useParams();
  return <Moved to={`/companions/${name}${rest ? `/${rest}` : ''}`} />;
}

/** Older bookmarks under `/next/...`: the same pages without the prefix. */
function NextMoved() {
  const { '*': rest = '' } = useParams();
  const [first, companion, app] = rest.split('/');
  if (first === 'channels' && companion && app) return <Moved to={`/companions/${companion}/channels/${app}`} />;
  return <Moved to={`/${rest}`} />;
}

export function Shell() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const navQuery = useNav();
  const nav = navQuery.data;
  const waiting = useOverview().data?.needs?.reduce((n, x) => n + x.count, 0) ?? nav?.attention ?? 0;
  const [scheme, toggleScheme] = useScheme();
  const [bar, setBar] = useState<BarConfig>({ title: '' });
  const largeTitle = useRef<HTMLHeadingElement>(null);
  const page = useRef<HTMLElement>(null);
  const [palette, setPalette] = useState(false);
  const [issue, setIssue] = useState<{ open: boolean; preset: IssuePreset }>({ open: false, preset: {} });
  const [ownSheet, setOwnSheet] = useState(false);
  const [foot, setFoot] = useState<PageFoot>('none');
  const keyboard = useKeyboardUp();
  const now = useNow();
  const { live } = useLive();
  const presenting = usePresentingSwitch();

  const decisions = useDecisions(
    useCallback((text, _a, undo) => say(text, { undo, for: HOLD, id: `decision ${_a.d.id}` }), []),
    useCallback((why: string) => sayError(why), []),
  );
  const openPalette = useCallback(() => {
    setPalette(true);
  }, []);
  const newIssue = useCallback((preset: IssuePreset = {}) => {
    setIssue({ open: true, preset });
  }, []);
  const feet = useRef(new Map<object, PageFoot>());
  const pageFoot = useCallback((owner: object, claim: PageFoot) => {
    if (claim === 'none') feet.current.delete(owner);
    else feet.current.set(owner, claim);
    setFoot([...feet.current.values()].at(-1) ?? 'none');
  }, []);
  const shell = useMemo<ShellApi>(
    () => ({ openPalette, newIssue, decisions, sheetUp: setOwnSheet, pageFoot }),
    [openPalette, newIssue, decisions, pageFoot],
  );
  useNewVersion(useCallback<Offer>((text, label, run, id) => say(text, { action: { label, run }, id, for: Infinity }), []));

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
    // a phone has no keys: a triple tap on a screen's large title switches presenting
    const tap = (e: MouseEvent) => {
      if (e.detail === 3 && e.target instanceof Element && e.target.closest('#screen-title')) presenting(e);
    };
    window.addEventListener('keydown', key);
    window.addEventListener('click', tap);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('click', tap);
    };
  }, [presenting]);

  const slot = useMemo(() => ({ set: setBar, largeTitle }), []);
  const places = PLACES.map((p) => (p.value === 'needs' ? { ...p, badge: waiting } : p));
  const more: MoreItem[] = [
    ...MACHINE.map((m) => ({ label: m.label, icon: m.icon, onSelect: () => void navigate(m.to) })),
    {
      label: scheme === 'dark' ? 'Light appearance' : 'Dark appearance',
      icon: scheme === 'dark' ? 'sun' : 'moon',
      onSelect: toggleScheme,
    },
  ];
  const compose = () => {
    newIssue();
  };
  const actions =
    bar.actions ?? (bar.back ? undefined : <BarButton icon="plus" label="New issue" perf="open-sheet" onClick={compose} />);
  const lost = navQuery.isError || (navQuery.dataUpdatedAt > 0 && now * 1000 - navQuery.dataUpdatedAt > LOST_MS);
  const away = keyboard || issue.open || palette || ownSheet;
  // Needs you shows every live card itself; elsewhere the first is pinned
  const pinned = pathname !== '/' ? live[0] : undefined;

  return (
    <ShellContext.Provider value={shell}>
      <AgentHues.Provider value={nav?.colors}>
        <AskProvider>
          <FeedbackBridge>
            <LogsProvider>
              <BarContext.Provider value={slot}>
                <Bars
                  title={bar.title}
                  back={bar.back?.label}
                  onBack={() => void navigate(bar.back?.to ?? '/')}
                  actions={actions}
                  more={more}
                  largeTitle={largeTitle}
                  width={bar.width}
                />
                <SideNav
                  places={places}
                  machine={MACHINE}
                  value={placeOf(pathname)}
                  onSearch={openPalette}
                  onBrand={presenting}
                />
                <Page pageRef={page} pinned={!!pinned && foot === 'none'} width={bar.width}>
                  <Suspense fallback={<SkeletonRows count={6} />}>
                    <Routes>
                      <Route path="/" element={<NeedsYou />} />
                      <Route path="/agents" element={<Agents />} />
                      <Route path="/agents/:name" element={<Agent />} />
                      <Route path="/agents/:name/accounts" element={<Accounts />} />
                      <Route path="/agents/:name/onboarding" element={<Onboarding />} />
                      <Route path="/agents/:profile/:name/*" element={<CompanionMoved />} />
                      <Route path="/companions" element={<Companions />} />
                      <Route path="/companions/:name/channels/:app" element={<Channel />} />
                      <Route path="/companions/:name/*" element={<Companion />} />
                      <Route path="/channels" element={<Channels />} />
                      <Route path="/channels/:id" element={<ChannelPage />} />
                      <Route path="/docket" element={<Docket />} />
                      <Route path="/docket/:ref" element={<Docket />} />
                      <Route path="/docket/:key/settings" element={<DocketSettings />} />
                      <Route path="/docket/:key/settings/:page/*" element={<DocketSettings />} />
                      <Route path="/system" element={<System />} />
                      <Route path="/status" element={<Moved to="/system" />} />
                      <Route path="/activity" element={<Activity />} />
                      <Route path="/manage" element={<Manage />} />
                      <Route path="/services" element={<Services />} />
                      <Route path="/config" element={<Configs />} />
                      <Route path="/config/*" element={<ConfigFile />} />
                      <Route path="/storage" element={<Storage />} />
                      <Route path="/cleanup" element={<Cleanup />} />
                      <Route path="/jobs" element={<Jobs />} />
                      <Route path="/secrets" element={<Secrets />} />
                      <Route path="/notifications" element={<Notifications />} />
                      <Route path="/display" element={<Display />} />
                      <Route path="/design" element={<Design />} />
                      <Route path="/next/*" element={<NextMoved />} />
                      <Route path="*" element={<Missing />} />
                    </Routes>
                  </Suspense>
                </Page>
                <Edges />
                {pinned && (
                  <LivePin
                    live={{ ...pinned, mark: <AgentMark name={pinned.agent} host={pinned.host} size="small" /> }}
                    more={live.length - 1}
                    away={away || foot !== 'none'}
                  />
                )}
                <Tabs
                  places={places}
                  value={placeOf(pathname)}
                  away={away || foot !== 'none'}
                  onChange={(v) => {
                    const to = PLACES.find((p) => p.value === v)?.to;
                    if (to) void navigate(to);
                  }}
                  onSearch={openPalette}
                />
                <Suspense>
                  {used.palette && (
                    <Palette
                      open={palette}
                      onOpenChange={setPalette}
                      decisions={decisions}
                      onNewIssue={(title) => {
                        newIssue({ title });
                      }}
                    />
                  )}
                  {used.issue && (
                    <NewIssue
                      open={issue.open}
                      preset={issue.preset}
                      onOpenChange={(open) => {
                        setIssue((x) => ({ ...x, open }));
                      }}
                    />
                  )}
                </Suspense>
                {lost && <Reconnecting />}
                <Toasts />
              </BarContext.Provider>
            </LogsProvider>
          </FeedbackBridge>
        </AskProvider>
      </AgentHues.Provider>
    </ShellContext.Provider>
  );
}
