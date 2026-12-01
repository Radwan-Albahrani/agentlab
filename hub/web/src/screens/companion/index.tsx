import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useParams } from 'react-router';
import { useCompanion } from '../../api/queries';
import type { Companion as Data, CompanionFeature } from '../../api/types';
import { NotFound, Screen } from '../../app/Screen';
import { casesOf, chatApp, needsYou, statePill, weekStats } from '../../lib/companion';
import { ago, capitalize, duration } from '../../lib/format';
import { useHashTab, useRawHash } from '../../lib/useHashTab';
import { useNow } from '../../lib/useNow';
import { hueTheme } from '../../theme/hues';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { ActButton } from '../../ui/actions';
import { Button, LinkButton, Pressable } from '../../ui/Button';
import { Disclosure } from '../../ui/controls';
import { FeedSection } from '../../ui/Feed';
import { Icon } from '../../ui/Icon';
import { Num } from '../../ui/motion';
import { Crumb } from '../../ui/page';
import { CompanionAvatar, Pill } from '../../ui/status';
import { type TabItem, Tabs } from '../../ui/Tabs';
import { Approvals } from './Approvals';
import { AskBox } from './AskBox';
import { Cases } from './Cases';
import { ChatAppContext } from './chatApp';
import { CompanionSettings } from './CompanionSettings';
import { Delivered } from './Delivered';
import { Blink, Notice } from './parts';
import { Polls } from './Polls';
import { PullRequests } from './PullRequests';
import { TaskTable, WaitingTasks, WorkingTasks } from './Tasks';
import { CompanionLogs } from './Upkeep';

const styles = stylex.create({
  // the health rail beside the work; on a phone it stacks above it, its details folded away
  layout: { display: 'flex', flexWrap: 'wrap', gap: space.huge, alignItems: 'flex-start' },
  rail: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '300px',
    maxWidth: { default: 360, [media.narrow]: 'none' },
    display: 'grid',
    gap: space.xl,
    minWidth: 0,
  },
  main: { flexGrow: 999, flexShrink: 1, flexBasis: '560px', minWidth: 0, display: 'grid', gap: space.xl },
  card: {
    display: 'grid',
    gap: space.lg,
    paddingBlock: space.xxl,
    paddingInline: space.xxl,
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
  stateLine: { display: 'flex', alignItems: 'center', gap: space.sm, flexWrap: 'wrap', fontSize: text.md },
  faint: { color: colors.muted },
  actions: { display: 'flex', gap: space.sm, flexWrap: 'wrap' },
  h2: { margin: 0, fontSize: text.md, fontWeight: 600 },
  rows: { display: 'grid', gap: space.md },
  // on a phone the rows fold behind "Details"; the summary line says what matters
  rowsWide: { display: { default: 'grid', [media.phone]: 'none' }, gap: space.md },
  phoneOnly: { display: { default: 'none', [media.phone]: 'block' } },
  row: { display: 'flex', justifyContent: 'space-between', gap: space.lg, fontSize: text.md, minWidth: 0 },
  rowValue: { textAlign: 'end', color: colors.muted, overflowWrap: 'anywhere' },
  good: { color: colors.ok, fontWeight: 600 },
  warn: { color: colors.warn, fontWeight: 600 },
  bad: { color: colors.bad, fontWeight: 600 },
  features: { display: 'grid', gap: space.sm },
  feature: { display: 'grid', gridTemplateColumns: '18px minmax(0, 1fr)', gap: space.sm, alignItems: 'start' },
  featureOn: { color: colors.ok, paddingTop: 2 },
  featureOff: { color: colors.faint, paddingTop: 2 },
  featureLabel: { fontSize: text.md, fontWeight: 500 },
  featureOffLabel: { fontSize: text.md, color: colors.muted },
  featureSub: { display: 'block', fontSize: text.xs, color: colors.muted },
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
  metricWarn: { borderColor: `color-mix(in srgb, ${colors.warn} 35%, ${colors.line})`, backgroundColor: colors.warnSoft },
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
  const now = useNow(5000);
  const waiting = waitingOnYou(d);
  const tabs: TabItem[] = [
    {
      value: 'work',
      label: 'Work',
      icon: 'home',
      count: waiting,
      alert: true,
      content: <Work d={d} />,
    },
  ];
  if (d.pulls)
    tabs.push({
      value: 'pulls',
      label: 'Pull requests',
      icon: 'pr',
      count: d.pulls.items.length,
      content: <PullRequests name={d.name} pulls={d.pulls} />,
    });
  tabs.push({ value: 'history', label: 'History', icon: 'history', content: <History d={d} now={now} /> });
  if (d.settings)
    tabs.push({
      value: 'settings',
      label: 'Settings',
      icon: 'sliders',
      content: (
        <CompanionSettings
          name={d.name}
          display={d.display}
          fields={d.settings}
          authors={authorsOf(d)}
          github={d.pulls?.github.people ?? []}
          repos={d.pulls?.github.repos ?? []}
          channels={d.channels ?? []}
        />
      ),
    });
  tabs.push({ value: 'logs', label: 'Logs', icon: 'log', content: <CompanionLogs name={d.name} /> });
  const [tab, setTab] = useHashTab(
    tabs.map((t) => t.value),
    OLD_TABS,
  );
  const has = (value: string) => tabs.some((t) => t.value === value);
  return (
    <>
      <Crumb profile={d.profile} here="Companion" />
      {d.state === 'unconfigured' && (
        <Notice
          tone="warn"
          icon="key"
          action={
            has('settings') ? (
              <Button
                label="See what's missing"
                icon="key"
                small
                variant="primary"
                onClick={() => {
                  setTab('settings');
                }}
              />
            ) : undefined
          }
        >
          <b>{d.display} is not set up yet.</b> Its {chatApp(d.app).name} {chatApp(d.app).made} or tokens are missing: type{' '}
          <b>/companion</b> in the agent&apos;s T3 and it sets everything up with you.
        </Notice>
      )}
      <div {...stylex.props(styles.layout)}>
        <aside {...stylex.props(styles.rail)} aria-label={`${d.display} status`}>
          <Identity d={d} now={now} />
          <Health d={d} now={now} go={setTab} />
          {d.features && <Features features={d.features} go={setTab} />}
        </aside>
        <div {...stylex.props(styles.main)}>
          <Numbers d={d} now={now} go={setTab} />
          <Tabs items={tabs} value={tab} onChange={setTab} label={`${d.display} views`} />
        </div>
      </div>
    </>
  );
}

/** Who it is and whether it's up, with the one action people reach for. */
function Identity({ d, now }: { d: Data; now: number }) {
  const [label, tone] = statePill(d.state, d.app);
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
      <div {...stylex.props(styles.stateLine)}>
        <Pill tone={tone} dot>
          {label}
        </Pill>
        {d.state !== 'offline' && d.since ? <span {...stylex.props(styles.faint)}>up {duration(now - d.since)}</span> : null}
        {d.state === 'offline' && d.seen ? <span {...stylex.props(styles.faint)}>last seen {ago(d.seen, now)}</span> : null}
      </div>
      <div {...stylex.props(styles.actions)}>
        <ActButton
          label="Restart"
          icon="power"
          small
          url={`/api/companions/${d.name}/restart`}
          confirm={`Restart ${d.display}? Running tasks continue in T3 and are picked up again.`}
        />
        <LinkButton label={`${d.profile} agent`} icon="arrow" small to={`/agents/${d.profile}`} />
      </div>
    </section>
  );
}

// the page's tabs before the redesign, so links and bookmarks to them still land in the right place
const OLD_TABS: Record<string, string> = {
  overview: 'work',
  tasks: 'history',
  cases: 'history',
  sent: 'history',
  polls: 'history',
  secrets: 'settings',
};

type Tone = 'good' | 'warn' | 'bad' | 'plain';
const toneStyle = (t: Tone) => (t === 'plain' ? null : styles[t]);

/** Whether it's connected, reaching the agent and current: one line on a phone, the rows on wider screens. */
function Health({ d, now, go }: { d: Data; now: number; go: (tab: string) => void }) {
  const app = chatApp(d.app).name;
  const h = d.health;
  const t = d.templateUpdate;
  const rows: [string, string, Tone][] = [
    [
      `${app} connection`,
      h.connected === undefined
        ? 'Unknown'
        : h.connected
          ? `Connected${h.workspace ? ` · ${h.workspace}` : ''}`
          : 'Not connected',
      h.connected ? 'good' : h.connected === false ? 'bad' : 'plain',
    ],
    ['Heartbeat', d.seen ? ago(d.seen, now) : 'none yet', d.state === 'offline' ? 'bad' : 'plain'],
    [
      'Agent (T3)',
      h.agentUp == null ? 'Unknown' : h.agentUp ? 'Reaching it' : 'Not reaching it',
      h.agentUp ? 'good' : h.agentUp === false ? 'bad' : 'plain',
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
      t?.state === 'conflict' || t?.state === 'reverted' ? 'warn' : 'plain',
    ],
    ['Last error', d.problem || 'None', d.problem ? 'bad' : 'plain'],
  ];
  const worst = rows.find((r) => r[2] === 'bad') ?? rows.find((r) => r[2] === 'warn');
  const summary = worst ? `${worst[0]}: ${worst[1]}` : `${app} connected · reaching the agent`;
  const list = (
    <>
      {rows.map(([k, v, tone]) => (
        <div key={k} {...stylex.props(styles.row)}>
          <span>{k}</span>
          <span {...stylex.props(styles.rowValue, toneStyle(tone))}>{v}</span>
        </div>
      ))}
    </>
  );
  return (
    <section {...stylex.props(styles.card)} aria-label="Health">
      <h2 {...stylex.props(styles.h2)}>Health</h2>
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(worst ? toneStyle(worst[2]) : styles.good)}>{summary}</span>
      </div>
      <div {...stylex.props(styles.rowsWide)}>{list}</div>
      <div {...stylex.props(styles.phoneOnly)}>
        <Disclosure label="Details">
          <div {...stylex.props(styles.rows)}>{list}</div>
        </Disclosure>
      </div>
      {d.problem && (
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

/** What it can do: on, or off with what turning it on takes. */
function Features({ features, go }: { features: CompanionFeature[]; go: (tab: string) => void }) {
  const on = features.filter((f) => f.on).length;
  const list = (
    <div {...stylex.props(styles.features)}>
      {features.map((f) => (
        <div key={f.key} {...stylex.props(styles.feature)}>
          <span {...stylex.props(f.on ? styles.featureOn : styles.featureOff)}>
            <Icon name={f.on ? 'check' : 'plus'} size={14} />
          </span>
          <span>
            <span {...stylex.props(f.on ? styles.featureLabel : styles.featureOffLabel)}>{f.label}</span>
            <span {...stylex.props(styles.featureSub)}>{f.on ? f.detail : f.how}</span>
          </span>
        </div>
      ))}
    </div>
  );
  return (
    <section {...stylex.props(styles.card)} aria-label="What it can do">
      <h2 {...stylex.props(styles.h2)}>
        What it can do · {on} of {features.length}
      </h2>
      {/* a phone shows the count and folds the list, so the work comes first */}
      <div {...stylex.props(styles.rowsWide)}>{list}</div>
      <div {...stylex.props(styles.phoneOnly)}>
        <Disclosure label={on === features.length ? 'All on' : `${features.length - on} off: what turning them on takes`}>
          {list}
        </Disclosure>
      </div>
      <Button
        label="Settings"
        icon="sliders"
        small
        onClick={() => {
          go('settings');
        }}
      />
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
  const waiting = waitingOnYou(d);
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
            go('history');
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

/** What needs you, what's running, and a box to ask it something. */
function Work({ d }: { d: Data }) {
  const working = <WorkingTasks tasks={d.tasks} name={d.name} />;
  const open = (d.decisions ?? []).filter((x) => x.state === 'waiting' || x.state === 'deciding');
  return (
    <>
      {d.decisions && <Approvals name={d.name} display={d.display} decisions={d.decisions} />}
      <WaitingTasks tasks={d.tasks} shown={new Set(open.map((x) => x.task).filter(Boolean))} />
      {d.channels ? (
        <div {...stylex.props(styles.split)}>
          <AskBox name={d.name} display={d.display} channels={d.channels} />
          {working}
        </div>
      ) : (
        working
      )}
      <FeedSection title="Recent activity" events={d.events.slice(0, 12)} />
    </>
  );
}

/** Everything it did, one kind at a time: tasks, cases, what it sent, polls. */
function History({ d, now }: { d: Data; now: number }) {
  const cases = casesOf(d.tasks);
  const kinds: TabItem[] = [
    { value: 'tasks', label: 'Tasks', count: d.tasks.length, content: <TaskTable tasks={d.tasks} now={now} /> },
  ];
  if (cases.length)
    kinds.push({
      value: 'cases',
      label: 'Cases',
      count: cases.filter(needsYou).length,
      content: <Cases tasks={d.tasks} me={d.display} />,
    });
  if (d.delivered)
    kinds.push({ value: 'sent', label: 'Sent', count: d.delivered.length, content: <Delivered events={d.delivered} /> });
  if (d.polls?.length)
    kinds.push({
      value: 'polls',
      label: 'Polls',
      count: d.polls.filter((p) => p.open).length,
      content: <Polls name={d.name} polls={d.polls} />,
    });
  const hash = useRawHash();
  const [kind, setKind] = useState(kinds.some((k) => k.value === hash) ? hash : 'tasks');
  return <Tabs items={kinds} value={kind} onChange={setKind} label="History by kind" />;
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

/** What waits on the owner: tasks waiting on them, plus requests and drafts (decisions with no task of their own). */
function waitingOnYou(d: Data) {
  const loose = (d.decisions ?? []).filter((x) => !x.task && (x.state === 'waiting' || x.state === 'deciding'));
  return d.tasks.filter((t) => t.status === 'waiting').length + loose.length;
}
