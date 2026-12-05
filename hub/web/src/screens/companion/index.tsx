import * as stylex from '@stylexjs/stylex';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import { useCompanion } from '../../api/queries';
import type { Companion as Data } from '../../api/types';
import { useActions } from '../../app/pageTitle';
import { NotFound, Screen } from '../../app/Screen';
import { CHANNEL_STATE, chatApp, statePill } from '../../lib/companion';
import { ago, capitalize, duration, plural } from '../../lib/format';
import { useHashTab } from '../../lib/useHashTab';
import { useNow } from '../../lib/useNow';
import { colors, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { LinkList, type Section as SectionChoice } from '../../ui/chrome';
import { FeedSection } from '../../ui/Feed';
import { Icon } from '../../ui/Icon';
import type { MenuEntry } from '../../ui/Menu';
import { Callout, Hero, PageHead } from '../../ui/page';
import { Card } from '../../ui/Card';
import { CompanionAvatar, Pill, type Tone } from '../../ui/status';
import { type TabItem, Tabs } from '../../ui/Tabs';
import { Approvals } from './Approvals';
import { AskBox } from './AskBox';
import { CasePage } from './CasePage';
import { Cases } from './Cases';
import { Channels } from './Channels';
import { ChatAppContext } from './chatApp';
import { SettingsList, SettingsPage, settingsTitle } from './CompanionSettings';
import { Delivered } from './Delivered';
import { Instructions } from './Instructions';
import { Polls } from './Polls';
import { PullRequests } from './PullRequests';
import { RestartPill, useRestartCompanion } from './Restart';
import { Routing } from './Routing';
import { TaskTable, WaitingTasks, WorkingTasks } from './Tasks';
import { CompanionLogs } from './Upkeep';

const styles = stylex.create({
  card: {
    display: 'grid',
    gap: space.md,
    paddingBlock: space.xl,
    paddingInline: space.xl,
  },
  h2: { margin: 0, fontSize: text.md, fontWeight: 600 },
  rows: { display: 'grid', gap: space.md },
  row: {
    display: 'grid',
    gridTemplateColumns: 'max-content minmax(0, 1fr)',
    alignItems: 'baseline',
    gap: space.lg,
    fontSize: text.md,
  },
  rowLabel: { color: colors.muted, whiteSpace: 'nowrap' },
  rowValue: { textAlign: 'end', color: colors.fg, overflowWrap: 'anywhere' },
  // one line, its time first: an old error stays readable without shouting
  errLine: { color: colors.faint, fontSize: text.sm, lineHeight: 1.45, overflowWrap: 'anywhere' },
  ok: { color: colors.ok, fontWeight: 600 },
  warn: { color: colors.warn, fontWeight: 600 },
  bad: { color: colors.bad, fontWeight: 600 },
  info: { color: colors.info, fontWeight: 600 },
  idle: {},
  faint: { color: colors.muted },
  stateLine: { display: 'inline-flex', alignItems: 'center', gap: space.sm, flexWrap: 'wrap' },
});

/** A companion's page (`/agents/<agent>/<companion>`) and the pages under it: its pull requests (`/pulls`), a case
 *  (`/cases/<id>`) and each setting (`/settings/<page>`). */
export function Companion() {
  const { profile = '', name = '', '*': rest = '' } = useParams();
  const query = useCompanion(name);
  const [kind = '', sub = ''] = rest.split('/');
  if (kind === 'cases' && sub) return <CasePage profile={profile} name={name} id={decodeURIComponent(sub)} />;
  const title = (query.data && titleOf(query.data, kind, sub)) ?? capitalize(name);
  return (
    <Screen title={title} query={query}>
      {(d) =>
        d.profile === profile ? (
          <ChatAppContext.Provider value={d.app}>
            <Page d={d} kind={kind} sub={sub} />
          </ChatAppContext.Provider>
        ) : (
          <NotFound />
        )
      }
    </Screen>
  );
}

/** The bar title of the page under the companion: null for one there is not. */
function titleOf(d: Data, kind: string, sub: string): string | null {
  if (!kind) return d.display;
  if (kind === 'pulls') return 'Pull requests';
  if (kind === 'settings') return settingsTitle(d, sub);
  return null;
}

function Page({ d, kind, sub }: { d: Data; kind: string; sub: string }) {
  if (!kind) return <CompanionView d={d} />;
  if (!d.mine) return <NotFound />;
  const page = subPage(d, kind, sub);
  // a page under the companion: titled by itself (the bar's title once it scrolls), Back to where it was opened
  return page ? (
    <>
      <PageHead title={titleOf(d, kind, sub) ?? d.display} />
      {page}
    </>
  ) : (
    <NotFound />
  );
}

/** What a page under the companion holds; null for one there is not. */
function subPage(d: Data, kind: string, sub: string): ReactNode {
  if (kind === 'pulls' && d.pulls) return <PullRequests name={d.name} pulls={d.pulls} title={`${d.pulls.items.length} open`} />;
  if (kind === 'settings') {
    if (sub === 'channels') return <Channels d={d} />;
    if (sub === 'routing') return <Routing d={d} />;
    if (sub === 'instructions') return <Instructions d={d} />;
    if (sub === 'diagnostics')
      return (
        <>
          <Health d={d} />
          <CompanionLogs name={d.name} />
        </>
      );
    if (settingsTitle(d, sub)) return <SettingsPage d={d} page={sub} />;
  }
  return null;
}

// hashes and tabs the page once had, and the page each now lives on, so links and bookmarks still land
const MOVED: Record<string, string> = {
  pulls: 'pulls',
  logs: 'settings/diagnostics',
  channels: 'settings/channels',
  routing: 'settings/routing',
  instructions: 'settings/instructions',
  secrets: 'settings/connection',
};
const OLD_TABS: Record<string, string> = { overview: 'work', tasks: 'history', setup: 'settings' };

function CompanionView({ d }: { d: Data }) {
  // the week's counts and the task table; the header keeps its own 5 s clock, so the page doesn't redraw
  const now = useNow(60_000);
  const navigate = useNavigate();
  const { hash, search } = useLocation();
  const base = `/agents/${d.profile}/${d.name}`;
  const moved = MOVED[hash.slice(1)];
  useEffect(() => {
    if (moved) void navigate(`${base}/${moved}${search}`, { replace: true });
  }, [moved, base, search, navigate]);
  usePageMenu(d);
  // each view has its own #hash: Work is the page's own, History holds its kinds
  const views = ['work', ...historyKinds(d).map((k) => k.value), 'settings'];
  const [view, setView] = useHashTab(views, OLD_TABS);
  const group = HISTORY.has(view) ? 'history' : view;
  // a tab is drawn once it is first opened, and kept: a second visit is instant
  const [seen, setSeen] = useState(() => new Set([group]));
  if (!seen.has(group)) setSeen(new Set([...seen, group]));
  const tabs: TabItem[] = [
    { value: 'work', label: 'Work', count: d.needsYou, alert: true, content: <Work d={d} /> },
    {
      value: 'history',
      label: 'History',
      count: d.caseCounts.you,
      alert: true,
      content: <History d={d} now={now} view={view} go={setView} />,
    },
    { value: 'settings', label: 'Settings', content: <SettingsList d={d} health={healthOf(d, now).summary} /> },
  ].map((t) => ({ ...t, content: seen.has(t.value) && t.content, keep: seen.has(t.value) }));
  return (
    <>
      <Header d={d} />
      {d.state === 'unconfigured' && (
        <Callout
          tone="warn"
          icon="key"
          action={
            d.settings ? (
              <Button
                label="See what's missing"
                icon="key"
                small
                variant="primary"
                onClick={() => {
                  void navigate(`${base}/settings/connection`);
                }}
              />
            ) : undefined
          }
        >
          <b>{d.display} is not set up yet.</b> Its {chatApp(d.app).name} {chatApp(d.app).made} or tokens are missing: type{' '}
          <b>/companion</b> in the agent&apos;s T3 and it sets everything up with you.
        </Callout>
      )}
      {d.mine ? (
        <Tabs items={tabs} value={group} onChange={setView} label={`${d.display} views`} />
      ) : (
        // someone else's companion (an admin checking on it): how it is, never its work
        <>
          <Callout tone="info" icon="key">
            {d.display} works for {d.profile}. Its work, cases, settings and logs are for its owner.
          </Callout>
          <Health d={d} />
        </>
      )}
    </>
  );
}

/** Its name over how it is: "● Live · 1 working · 1 needs you". */
function Header({ d }: { d: Data }) {
  const now = useNow(5000);
  // disconnected names the app that is down, not its home app
  const [label, tone] = statePill(d.state, d.health.down.join(' and ') || chatApp(d.app).name);
  const working = d.tasks.filter((t) => t.status === 'working').length;
  return (
    <Hero
      profile={d.profile}
      avatar={<CompanionAvatar profile={d.profile} size="lg" />}
      title={d.display}
      sub={
        <span {...stylex.props(styles.stateLine)}>
          <RestartPill d={d}>
            <Pill tone={tone} dot>
              {label}
            </Pill>
          </RestartPill>
          {d.state === 'offline'
            ? d.seen && <span {...stylex.props(styles.faint)}>last seen {ago(d.seen, now)}</span>
            : `${working} working${d.needsYou ? ` · ${d.needsYou} ${d.needsYou === 1 ? 'needs' : 'need'} you` : ''}`}
        </span>
      }
    />
  );
}

/** The page's own actions, in the bar's ••• menu: restarting it, its logs and its agent. */
function usePageMenu(d: Data) {
  const navigate = useNavigate();
  const { restart } = useRestartCompanion(d);
  const latest = useRef({ navigate, restart });
  useLayoutEffect(() => {
    latest.current = { navigate, restart };
  });
  const base = `/agents/${d.profile}/${d.name}`;
  const entries = useMemo<MenuEntry[]>(
    () =>
      d.mine
        ? [
            { label: 'Restart', icon: 'power', onSelect: () => latest.current.restart() },
            { label: 'Logs', icon: 'log', onSelect: () => latest.current.navigate(`${base}/settings/diagnostics`) },
            { label: `${d.profile} agent`, icon: 'arrow', onSelect: () => latest.current.navigate(`/agents/${d.profile}`) },
          ]
        : [],
    [d.mine, d.profile, base],
  );
  useActions(entries);
}

/** Whether it's connected, reaching the agent and current: the rows, and the one line that leads them. */
function healthOf(d: Data, now: number) {
  const app = chatApp(d.app).name;
  const h = d.health;
  const t = d.templateUpdate;
  const host = h.workspace.replace(/^https?:\/\//, '').replace(/\/$/, '');
  // what an offline companion last said about its connections is stale: it says nothing now
  const offline = d.state === 'offline';
  const stale: [string, Tone] = ['Unknown while offline', 'idle'];
  // each chat app in its own state, the hub's derivation: one app down never makes another read as down
  const apps: [string, string, Tone][] = d.apps.map((a) => {
    if (offline) return [a.name, ...stale];
    if (a.state === 'live') return [a.name, a.id === d.app && host ? `Connected · ${host}` : 'Connected', 'ok'];
    if (a.state === 'down') return [a.name, 'Not reachable', 'bad'];
    const [label, tone] = CHANNEL_STATE[a.state];
    return [a.name, label, tone === 'warn' ? 'warn' : 'idle'];
  });
  const rows: [string, string, Tone][] = [
    ...(apps.length ? apps : [[app, ...stale] as [string, string, Tone]]),
    ['Heartbeat', d.seen ? ago(d.seen, now) : 'none yet', offline ? 'bad' : 'idle'],
    [
      'Agent (T3)',
      ...(offline
        ? stale
        : ([
            h.agentUp === null || h.agentUp === undefined ? 'Unknown' : h.agentUp ? 'Reaching it' : 'Not reaching it',
            h.agentUp ? 'ok' : h.agentUp === false ? 'bad' : 'idle',
          ] as [string, Tone])),
    ],
    [
      'Template',
      !t?.state || t.state === 'up-to-date' || t.state === 'merged'
        ? 'Up to date'
        : t.state === 'conflict'
          ? 'Update needs merging'
          : t.state === 'reverted'
            ? 'Last update reverted'
            : 'Update waiting',
      t?.state === 'conflict' || t?.state === 'reverted' ? 'warn' : 'idle',
    ],
  ];
  // the headline is how it is now; a past error (it is live again) is a quiet line below, never the headline
  const worst = rows.find((r) => r[2] === 'bad') ?? rows.find((r) => r[2] === 'warn');
  const summary = offline
    ? `Offline: no heartbeat ${d.seen ? `since ${ago(d.seen, now)}` : 'yet'}`
    : worst
      ? `${worst[0]}: ${worst[1]}`
      : d.state === 'live'
        ? 'All good'
        : `Not running (${d.state})`;
  const tone: Tone = offline ? 'bad' : worst ? worst[2] : 'ok';
  return { rows, summary, tone };
}

/** Its health, row by row: Settings › Diagnostics, over its logs. */
export function Health({ d }: { d: Data }) {
  const now = useNow(5000);
  const { rows, summary, tone } = healthOf(d, now);
  const live = d.state === 'live';
  return (
    <section aria-label="Health">
      <Card>
        <div {...stylex.props(styles.card)}>
          <h2 {...stylex.props(styles.h2)}>Health</h2>
          <span {...stylex.props(styles[tone])}>{summary}</span>
          <div {...stylex.props(styles.rows)}>
            {rows.map(([k, v, t]) => (
              <div key={k} {...stylex.props(styles.row)}>
                <span {...stylex.props(styles.rowLabel)}>{k}</span>
                <span {...stylex.props(styles.rowValue, styles[t])}>{v}</span>
              </div>
            ))}
            {d.state !== 'offline' && d.since ? (
              <div {...stylex.props(styles.row)}>
                <span {...stylex.props(styles.rowLabel)}>Up</span>
                <span {...stylex.props(styles.rowValue)}>{duration(now - d.since)}</span>
              </div>
            ) : null}
            {d.problem && (
              <span {...stylex.props(styles.errLine, !live && styles.bad)}>
                {live ? 'Last error, since recovered: ' : 'Error: '}
                {d.problem.length > 160 ? `${d.problem.slice(0, 160)}…` : d.problem}
              </span>
            )}
          </div>
        </div>
      </Card>
    </section>
  );
}

/** What needs you, what's running, its pull requests one row away, a box to ask it something, and the latest. */
function Work({ d }: { d: Data }) {
  const open = (d.decisions ?? []).filter((x) => x.state === 'waiting' || x.state === 'deciding');
  return (
    <>
      <Approvals name={d.name} display={d.display} decisions={d.decisions ?? []} count={d.needsYou}>
        <WaitingTasks tasks={d.tasks} shown={new Set(open.map((x) => x.task).filter(Boolean))} />
      </Approvals>
      <WorkingTasks tasks={d.tasks} name={d.name} />
      {d.pulls && <PullsRow d={d} />}
      {d.channels && <AskBox name={d.name} display={d.display} channels={d.channels} />}
      <FeedSection title="Recent activity" events={d.events.slice(0, 6)} />
    </>
  );
}

/** "41 open pull requests · 1 blocking · 2 in review" ›, opening the list on its own page. */
function PullsRow({ d }: { d: Data }) {
  const items = d.pulls?.items ?? [];
  const blocking = items.filter((p) => p.outcome === 'blocking').length;
  const reviewing = items.filter((p) => p.outcome === 'reviewing').length;
  return (
    <LinkList
      label="Pull requests"
      rows={[
        {
          to: `/agents/${d.profile}/${d.name}/pulls`,
          title: plural(items.length, 'open pull request'),
          detail:
            [blocking && `${blocking} blocking`, reviewing && `${reviewing} in review`].filter(Boolean).join(' · ') || undefined,
          icon: <Icon name="pr" size={18} />,
          tile: blocking ? 'bad' : true,
        },
      ]}
    />
  );
}

// History's kinds besides its own Tasks
const HISTORY = new Set(['history', 'cases', 'sent', 'polls']);

/** The kinds of history it has; Tasks is History's own #history. */
function historyKinds(d: Data): SectionChoice[] {
  return [
    { value: 'history', label: 'Tasks', icon: 'log', count: d.taskCount },
    ...(d.caseCounts.all ? [{ value: 'cases', label: 'Cases', icon: 'chat', count: d.caseCounts.you || d.caseCounts.all }] : []),
    ...(d.delivered ? [{ value: 'sent', label: 'Sent', icon: 'send', count: d.delivered.length }] : []),
    ...(d.polls?.length ? [{ value: 'polls', label: 'Polls', icon: 'poll', count: d.polls.filter((p) => p.open).length }] : []),
  ];
}

/** Everything it did, one kind at a time (tasks, cases, what it sent, polls); the kind's title switches kind. */
function History({ d, now, view, go }: { d: Data; now: number; view: string; go: (view: string) => void }) {
  const views = { sections: historyKinds(d), value: HISTORY.has(view) ? view : 'history', onChange: go };
  const shown =
    view === 'cases' ? (
      <Cases d={d} views={views} />
    ) : view === 'sent' && d.delivered ? (
      <Delivered events={d.delivered} views={views} />
    ) : view === 'polls' && d.polls ? (
      <Polls name={d.name} polls={d.polls} views={views} />
    ) : (
      <TaskTable name={d.name} now={now} views={views} />
    );
  // what runs now, wherever you look: your own requests and colleagues' cases alike
  return (
    <>
      <WorkingTasks tasks={d.tasks} name={d.name} pinned={{ base: `/agents/${d.profile}/${d.name}` }} />
      {shown}
    </>
  );
}
