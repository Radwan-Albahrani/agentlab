import * as stylex from '@stylexjs/stylex';
import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { useCompanion } from '../../api/queries';
import type { Companion as Data } from '../../api/types';
import { NotFound, Screen } from '../../app/Screen';
import { CHANNEL_STATE, chatApp, statePill, weekStats } from '../../lib/companion';
import { ago, capitalize, duration } from '../../lib/format';
import { useHashTab } from '../../lib/useHashTab';
import { useNow } from '../../lib/useNow';
import { hueTheme } from '../../theme/hues';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button, LinkButton, Pressable } from '../../ui/Button';
import { LinkList, type Section as SectionChoice } from '../../ui/chrome';
import { Disclosure } from '../../ui/controls';
import { FeedSection } from '../../ui/Feed';
import { Icon } from '../../ui/Icon';
import { Stack } from '../../ui/layout';
import { Blink, Num } from '../../ui/motion';
import { Callout } from '../../ui/page';
import { CompanionAvatar, Pill, type Tone } from '../../ui/status';
import { type TabItem, Tabs } from '../../ui/Tabs';
import { Approvals } from './Approvals';
import { AskBox } from './AskBox';
import { Cases } from './Cases';
import { Channels } from './Channels';
import { ChatAppContext } from './chatApp';
import { CompanionSettings } from './CompanionSettings';
import { Delivered } from './Delivered';
import { Instructions } from './Instructions';
import { Polls } from './Polls';
import { PullRequests } from './PullRequests';
import { RestartCompanion, RestartPill } from './Restart';
import { Routing } from './Routing';
import { TaskTable, WaitingTasks, WorkingTasks } from './Tasks';
import { CompanionLogs } from './Upkeep';

const styles = stylex.create({
  // the health rail beside the work; on a phone the work comes first: a compact identity, the work, then health
  layout: {
    display: 'flex',
    flexWrap: 'wrap',
    flexDirection: { default: 'row', [media.nav]: 'column' },
    gap: { default: space.huge, [media.nav]: space.xl },
    alignItems: { default: 'flex-start', [media.nav]: 'stretch' },
  },
  rail: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '300px',
    maxWidth: { default: 360, [media.narrow]: 'none' },
    // on a phone its two cards take their own places around the work
    display: { default: 'grid', [media.nav]: 'contents' },
    gap: space.xl,
    minWidth: 0,
  },
  main: {
    flexGrow: 999,
    flexShrink: 1,
    flexBasis: { default: '560px', [media.nav]: 'auto' },
    order: { default: null, [media.nav]: 1 },
    minWidth: 0,
    display: 'grid',
    gap: space.xl,
  },
  railLast: { order: { default: null, [media.nav]: 2 } },
  card: {
    display: 'grid',
    gap: { default: space.lg, [media.nav]: space.md },
    paddingBlock: { default: space.xxl, [media.nav]: space.xl },
    paddingInline: { default: space.xxl, [media.nav]: space.xl },
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
    minWidth: 0,
  },
  identity: { display: 'flex', alignItems: 'center', gap: space.lg, minWidth: 0 },
  name: {
    margin: 0,
    fontFamily: font.display,
    fontSize: text.xxl,
    fontWeight: 600,
    lineHeight: 1.15,
    overflowWrap: 'anywhere',
  },
  kicker: { fontSize: text.xs, color: colors.muted },
  // on a phone the state and the actions share one line
  footer: {
    display: { default: 'contents', [media.nav]: 'flex' },
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.sm,
    flexWrap: 'wrap',
  },
  stateLine: { display: 'flex', alignItems: 'center', gap: space.sm, flexWrap: 'wrap', fontSize: text.md },
  faint: { color: colors.muted },
  actions: { display: 'flex', gap: space.sm, flexWrap: 'wrap' },
  h2: { margin: 0, fontSize: text.md, fontWeight: 600 },
  rows: { display: 'grid', gap: space.md },
  // on a phone the rows fold behind "Details"; the summary line says what matters
  rowsWide: { display: { default: 'grid', [media.phone]: 'none' }, gap: space.md },
  phoneOnly: { display: { default: 'none', [media.phone]: 'block' } },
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
  // the numbers that matter, each opening its view
  strip: {
    display: 'grid',
    gridTemplateColumns: { default: 'repeat(4, minmax(0, 1fr))', [media.phone]: 'repeat(2, minmax(0, 1fr))' },
    gap: space.md,
  },
  metric: {
    appearance: 'none',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    display: 'grid',
    gap: space.xxxs,
    paddingBlock: space.lg,
    paddingInline: space.xl,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    color: colors.fg,
    backgroundColor: { default: colors.panel, ':hover': colors.hover },
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  metricWarn: { borderColor: colors.warnLine, backgroundColor: colors.warnSoft },
  metricValue: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    fontFamily: font.mono,
    fontSize: text.xxl,
    fontWeight: 500,
    lineHeight: 1.1,
    fontVariantNumeric: 'tabular-nums',
  },
  metricLabel: { fontSize: text.xs, color: colors.muted },
  quiet: { color: colors.faint },
  live: { color: colors.info },
  warnValue: { color: colors.warn },
  split: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1.3fr) minmax(0, 1fr)', [media.narrow]: '1fr' },
    gap: space.xl,
    alignItems: 'start',
  },
});

export function Companion() {
  const { profile = '', name = '' } = useParams();
  const query = useCompanion(name);
  return (
    <Screen title={capitalize(name)} query={query}>
      {(d) =>
        d.profile === profile ? (
          <ChatAppContext.Provider value={d.app}>
            <CompanionView d={d} />
          </ChatAppContext.Provider>
        ) : (
          <NotFound />
        )
      }
    </Screen>
  );
}

function CompanionView({ d }: { d: Data }) {
  // the week's counts and the task table; Identity and Health keep their own 5 s clock, so the page doesn't redraw
  const now = useNow(60_000);
  // each view has its own #hash; the four groups hold them
  const views = [
    'work',
    ...(d.pulls ? ['pulls'] : []),
    ...historyKinds(d).map((k) => k.value),
    'setup',
    ...setupPages(d).map((p) => p.value),
    'logs',
  ];
  const [view, setView] = useHashTab(views, OLD_TABS);
  const go = (to: string) => {
    setView(to);
    // #pulls is a place on Work: asking for it brings it into view
    if (to === 'pulls') requestAnimationFrame(scrollToPulls);
  };
  // only on arrival: a filter on the list writes #pulls too, and must not move the page
  const [arrivedAtPulls] = useState(view === 'pulls');
  useEffect(() => {
    if (arrivedAtPulls) scrollToPulls();
  }, [arrivedAtPulls]);
  const group = GROUP[view] ?? view;
  const tabs: TabItem[] = [
    { value: 'work', label: 'Work', icon: 'home', count: d.needsYou, alert: true, content: <Work d={d} /> },
    {
      value: 'history',
      label: 'History',
      icon: 'history',
      count: d.caseCounts.you,
      alert: true,
      content: <History d={d} now={now} view={view} go={go} />,
    },
    { value: 'setup', label: 'Setup', icon: 'sliders', content: <Setup d={d} view={view} go={go} /> },
    { value: 'logs', label: 'Logs', icon: 'log', content: <CompanionLogs name={d.name} /> },
  ];
  return (
    <>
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
                  go('settings');
                }}
              />
            ) : undefined
          }
        >
          <b>{d.display} is not set up yet.</b> Its {chatApp(d.app).name} {chatApp(d.app).made} or tokens are missing: type{' '}
          <b>/companion</b> in the agent&apos;s T3 and it sets everything up with you.
        </Callout>
      )}
      <div {...stylex.props(styles.layout)}>
        <aside {...stylex.props(styles.rail)} aria-label={`${d.display} status`}>
          <Identity
            d={d}
            onLogs={
              d.mine
                ? () => {
                    go('logs');
                  }
                : undefined
            }
          />
          <Health d={d} go={go} />
        </aside>
        {d.mine ? (
          <div {...stylex.props(styles.main)}>
            <Numbers d={d} now={now} go={go} />
            <Tabs items={tabs} value={group} onChange={go} label={`${d.display} views`} />
          </div>
        ) : (
          // someone else's companion (an admin checking on it): how it is and its counts, never its work
          <div {...stylex.props(styles.main)}>
            <Numbers d={d} now={now} go={() => undefined} />
            <Callout tone="info" icon="key">
              {d.display} works for {d.profile}. Its work, cases, settings and logs are for its owner.
            </Callout>
          </div>
        )}
      </div>
    </>
  );
}

/** Who it is and whether it's up, with the one action people reach for. */
function Identity({ d, onLogs }: { d: Data; onLogs?: () => void }) {
  const now = useNow(5000);
  // disconnected names the app that is down, not its home app
  const [label, tone] = statePill(d.state, d.health.down.join(' and ') || chatApp(d.app).name);
  return (
    <section {...stylex.props(hueTheme(d.profile), styles.card)}>
      <div {...stylex.props(styles.identity)}>
        <CompanionAvatar profile={d.profile} size="lg" />
        <div>
          <h1 {...stylex.props(styles.name)}>{d.display}</h1>
          <div {...stylex.props(styles.kicker)}>
            {chatApp(d.app).name} companion of the {d.profile} agent
          </div>
        </div>
      </div>
      <div {...stylex.props(styles.footer)}>
        <div {...stylex.props(styles.stateLine)}>
          <RestartPill d={d}>
            <Pill tone={tone} dot>
              {label}
            </Pill>
          </RestartPill>
          {d.state !== 'offline' && d.since ? <span {...stylex.props(styles.faint)}>up {duration(now - d.since)}</span> : null}
          {d.state === 'offline' && d.seen ? <span {...stylex.props(styles.faint)}>last seen {ago(d.seen, now)}</span> : null}
        </div>
        <div {...stylex.props(styles.actions)}>
          <RestartCompanion d={d} onLogs={onLogs} />
          <LinkButton label={`${d.profile} agent`} icon="arrow" small to={`/agents/${d.profile}`} />
        </div>
      </div>
    </section>
  );
}

// hashes the page once had, so links and bookmarks to them still land in the right place
const OLD_TABS: Record<string, string> = {
  overview: 'work',
  tasks: 'history',
  secrets: 'settings',
};

// the group each view sits in (a group's own name opens its first view)
const GROUP: Record<string, string> = {
  pulls: 'work',
  cases: 'history',
  sent: 'history',
  polls: 'history',
  channels: 'setup',
  routing: 'setup',
  instructions: 'setup',
  settings: 'setup',
};

const scrollToPulls = () => {
  document.getElementById('pulls')?.scrollIntoView({ block: 'start' });
};

/** Whether it's connected, reaching the agent and current: one line on a phone, the rows on wider screens. */
export function Health({ d, go }: { d: Data; go: (tab: string) => void }) {
  const now = useNow(5000);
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
            h.agentUp == null ? 'Unknown' : h.agentUp ? 'Reaching it' : 'Not reaching it',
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
  const live = d.state === 'live';
  const summary = offline
    ? `Offline: no heartbeat ${d.seen ? `since ${ago(d.seen, now)}` : 'yet'}`
    : worst
      ? `${worst[0]}: ${worst[1]}`
      : live
        ? 'All good'
        : `Not running (${d.state})`;
  const list = (
    <>
      {rows.map(([k, v, tone]) => (
        <div key={k} {...stylex.props(styles.row)}>
          <span {...stylex.props(styles.rowLabel)}>{k}</span>
          <span {...stylex.props(styles.rowValue, styles[tone])}>{v}</span>
        </div>
      ))}
      {d.problem && (
        <span {...stylex.props(styles.errLine, !live && styles.bad)}>
          {live ? 'Last error, since recovered: ' : 'Error: '}
          {d.problem.length > 160 ? `${d.problem.slice(0, 160)}…` : d.problem}
        </span>
      )}
    </>
  );
  return (
    <section {...stylex.props(styles.card, styles.railLast)} aria-label="Health">
      <h2 {...stylex.props(styles.h2)}>Health</h2>
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(offline ? styles.bad : worst ? styles[worst[2]] : styles.ok)}>{summary}</span>
      </div>
      <div {...stylex.props(styles.rowsWide)}>{list}</div>
      <div {...stylex.props(styles.phoneOnly)}>
        <Disclosure label="Details">
          <div {...stylex.props(styles.rows)}>{list}</div>
        </Disclosure>
      </div>
      {d.problem && d.mine && (
        <Button
          label="Open the logs"
          icon="log"
          small
          onClick={() => {
            go('logs');
          }}
        />
      )}
    </section>
  );
}

function Metric({
  value,
  label,
  tone,
  live,
  onClick,
  alarm,
}: {
  value: number;
  label: string;
  tone?: stylex.StyleXStyles;
  live?: boolean;
  onClick: () => void;
  alarm?: boolean;
}) {
  return (
    <Pressable look={[styles.metric, alarm && styles.metricWarn]} onClick={onClick}>
      <span {...stylex.props(styles.metricValue, tone ?? styles.quiet)}>
        <Num value={value} />
        {live && <Blink />}
      </span>
      <span {...stylex.props(styles.metricLabel)}>{label}</span>
    </Pressable>
  );
}

/** The four numbers that matter, each opening its view. */
function Numbers({ d, now, go }: { d: Data; now: number; go: (tab: string) => void }) {
  const waiting = d.needsYou;
  const working = d.tasks.filter((t) => t.status === 'working').length;
  const s = weekStats(d.tasks, d.sentThisWeek, now);
  const reviewing =
    d.pulls?.items.filter((p) => p.review && ['queued', 'working', 'waiting', 'paused'].includes(p.review.status)).length ?? 0;
  return (
    <div {...stylex.props(styles.strip)}>
      <Metric
        value={waiting}
        label="Needs you"
        tone={waiting ? styles.warnValue : undefined}
        alarm={waiting > 0}
        onClick={() => {
          go('work');
        }}
      />
      <Metric
        value={working}
        label="Working now"
        tone={working ? styles.live : undefined}
        live={working > 0}
        onClick={() => {
          go('work');
        }}
      />
      {d.pulls ? (
        <Metric
          value={d.pulls.items.length}
          label={reviewing ? `Open PRs · ${reviewing} in review` : 'Open PRs'}
          tone={reviewing ? styles.live : undefined}
          live={reviewing > 0}
          onClick={() => {
            go('pulls');
          }}
        />
      ) : (
        <Metric
          value={s.sent}
          label="Sent this week"
          onClick={() => {
            go(d.delivered ? 'sent' : 'history');
          }}
        />
      )}
      <Metric
        value={s.done}
        label="Done this week"
        onClick={() => {
          go('history');
        }}
      />
    </div>
  );
}

/** What needs you, what's running, a box to ask it something, and its pull requests. */
function Work({ d }: { d: Data }) {
  const working = <WorkingTasks tasks={d.tasks} name={d.name} />;
  const open = (d.decisions ?? []).filter((x) => x.state === 'waiting' || x.state === 'deciding');
  return (
    <>
      <Approvals name={d.name} display={d.display} decisions={d.decisions ?? []} count={d.needsYou}>
        <WaitingTasks tasks={d.tasks} shown={new Set(open.map((x) => x.task).filter(Boolean))} />
      </Approvals>
      {d.channels ? (
        <div {...stylex.props(styles.split)}>
          <AskBox name={d.name} display={d.display} channels={d.channels} />
          {working}
        </div>
      ) : (
        working
      )}
      {d.pulls && <PullRequests name={d.name} pulls={d.pulls} />}
      <FeedSection title="Recent activity" events={d.events.slice(0, 12)} />
    </>
  );
}

/** The kinds of history it has; Tasks is History's own #history. */
function historyKinds(d: Data): SectionChoice[] {
  return [
    { value: 'history', label: 'Tasks', icon: 'log', count: d.tasks.length },
    ...(d.caseCounts.all ? [{ value: 'cases', label: 'Cases', icon: 'chat', count: d.caseCounts.you || d.caseCounts.all }] : []),
    ...(d.delivered ? [{ value: 'sent', label: 'Sent', icon: 'send', count: d.delivered.length }] : []),
    ...(d.polls?.length ? [{ value: 'polls', label: 'Polls', icon: 'poll', count: d.polls.filter((p) => p.open).length }] : []),
  ];
}

/** Everything it did, one kind at a time (tasks, cases, what it sent, polls); the kind's title switches kind. */
function History({ d, now, view, go }: { d: Data; now: number; view: string; go: (view: string) => void }) {
  const views = { sections: historyKinds(d), value: view, onChange: go };
  if (view === 'cases') return <Cases name={d.name} counts={d.caseCounts} me={d.display} views={views} />;
  if (view === 'sent' && d.delivered) return <Delivered events={d.delivered} views={views} />;
  if (view === 'polls' && d.polls) return <Polls name={d.name} polls={d.polls} views={views} />;
  return <TaskTable tasks={d.tasks} now={now} views={views} />;
}

/** The pages that set it up; Setup's own #setup lists them. */
function setupPages(d: Data): { value: string; title: string; detail: string; icon: string; warn: boolean }[] {
  const pages = [
    {
      value: 'channels',
      title: 'Channels',
      detail: d.apps.length ? d.apps.map((a) => a.name).join(', ') : 'Where people reach it',
      icon: 'chat',
      warn: d.apps.some((a) => a.state === 'down'),
    },
  ];
  if (d.settings)
    pages.push(
      { value: 'routing', title: 'Routing', detail: 'Where notices go, and rules', icon: 'bell', warn: false },
      {
        value: 'instructions',
        title: 'Instructions',
        detail: 'What it always keeps in mind',
        icon: 'edit',
        warn: false,
      },
      {
        value: 'settings',
        title: 'Settings',
        detail: 'Who can use it, reviews, secrets',
        icon: 'sliders',
        warn: d.state === 'unconfigured',
      },
    );
  return pages;
}

/** How it is set up: a list of its pages, each opening in its place with a way back. */
function Setup({ d, view, go }: { d: Data; view: string; go: (view: string) => void }) {
  if (view === 'setup')
    return (
      <LinkList
        label="Setup"
        rows={setupPages(d).map((p) => ({
          to: `#${p.value}`,
          onPress: () => {
            go(p.value);
          },
          title: p.title,
          detail: p.detail,
          icon: <Icon name={p.icon} size={18} />,
          tile: p.warn ? 'warn' : true,
        }))}
      />
    );
  const page =
    view === 'routing' ? (
      <Routing d={d} />
    ) : view === 'instructions' ? (
      <Instructions d={d} />
    ) : view === 'settings' && d.settings ? (
      <CompanionSettings
        name={d.name}
        display={d.display}
        fields={d.settings}
        authors={authorsOf(d)}
        github={d.pulls?.github.people ?? []}
        repos={d.pulls?.github.repos ?? []}
        channels={d.channels ?? []}
        apps={d.apps.map((a) => a.id)}
      />
    ) : (
      <Channels d={d} />
    );
  return (
    <Stack gap="lg">
      <div>
        <Button
          label="Setup"
          icon="back"
          small
          variant="quiet"
          onClick={() => {
            go('setup');
          }}
        />
      </div>
      {page}
    </Stack>
  );
}

/** Who opened the pull requests the companion sees, most pull requests first. */
function authorsOf(d: Data) {
  const by = new Map<string, { login: string; avatar: string; prs: number }>();
  for (const p of d.pulls?.items ?? []) {
    const a = by.get(p.author) ?? { login: p.author, avatar: p.avatar, prs: 0 };
    a.prs += 1;
    by.set(p.author, a);
  }
  return [...by.values()].filter((a) => a.login !== d.pulls?.me).sort((a, b) => b.prs - a.prs);
}
