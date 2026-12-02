import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { Link } from 'react-router';
import { useCompanionTasks } from '../../api/queries';
import type { Task, TaskKindFilter, TaskOutcome } from '../../api/types';
import {
  askers,
  slackPlain,
  resumesLabel,
  TASK_KINDS,
  TASK_OUTCOMES,
  TASK_PILL,
  taskAge,
  taskWho,
  WAITING,
} from '../../lib/companion';
import { ago, capitalize, duration, plural } from '../../lib/format';
import { useWide } from '../../lib/useMedia';
import { useNow } from '../../lib/useNow';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { LinkButton, Peek } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Icon } from '../../ui/Icon';
import { HScroll, Inline } from '../../ui/layout';
import { Appear, Blink, LiveLine } from '../../ui/motion';
import { Segments } from '../../ui/controls';
import { Empty, Loading, Section, type SectionViews } from '../../ui/page';
import { Pager } from '../../ui/Pager';
import { IconBox, List, Row } from '../../ui/Row';
import { Pill } from '../../ui/status';
import { Table, Td, Th, Tr } from '../../ui/Table';
import { When } from '../../ui/When';
import { Select } from '../../ui/Select';
import { useChatApp } from './chatApp';
import { Markdown } from '../../ui/Markdown';
import { Mono } from '../../ui/text';

const PAGE = 12;

const styles = stylex.create({
  // what waits on you, each with the button that takes you there (edged like the decision cards above it)
  attention: {
    overflow: 'hidden',
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.accentLine,
    backgroundColor: colors.panel,
  },
  live: {
    position: 'relative',
    display: 'grid',
    // on a phone the title takes the row and the timer and links drop under it
    gridTemplateColumns: { default: '32px minmax(0, 1fr) auto auto', [media.phone]: '32px minmax(0, 1fr) auto' },
    gap: space.md,
    alignItems: 'center',
    paddingBlock: space.md,
    paddingInline: { default: space.xxl, [media.phone]: space.lg },
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    transitionProperty: 'background-color',
    transitionDuration: '140ms',
  },
  liveBody: { minWidth: 0, gridColumn: { default: null, [media.phone]: '2 / -1' } },
  liveTitle: {
    fontWeight: 500,
    color: 'inherit',
    textDecoration: 'none',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: { default: 'nowrap', [media.phone]: 'normal' },
    overflowWrap: 'anywhere',
    display: { default: 'block', [media.phone]: '-webkit-box' },
    width: '100%',
    WebkitLineClamp: { default: null, [media.phone]: 2 },
    WebkitBoxOrient: { default: null, [media.phone]: 'vertical' },
  },
  liveMeta: {
    fontSize: text.sm,
    color: colors.faint,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: { default: 'nowrap', [media.phone]: 'normal' },
    overflowWrap: 'anywhere',
  },
  liveTime: { gridColumn: { default: null, [media.phone]: '2' }, justifySelf: 'start' },
  timer: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    fontFamily: font.mono,
    fontSize: text.md,
    fontWeight: 500,
    color: colors.info,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  // paused by a usage limit: a calm amber note instead of the ticking timer
  paused: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    fontSize: text.sm,
    color: colors.warn,
    whiteSpace: 'nowrap',
  },
  links: { display: 'flex', gap: space.xxs },
  title: { fontWeight: 500, overflowWrap: 'anywhere' },
  detail: {
    display: 'flex',
    alignItems: 'center',
    gap: space.xs,
    color: colors.muted,
    fontSize: text.md,
    overflowWrap: 'anywhere',
  },
  meta: {
    fontFamily: font.mono,
    fontSize: text.sm,
    color: colors.faint,
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
});

const KIND_ICON: Record<string, string> = { errand: 'send', task: 'chat', review: 'pr' };

function TaskLinks({ t, primary = false, compact = false }: { t: Task; primary?: boolean; compact?: boolean }) {
  const app = useChatApp();
  return (
    <>
      {t.slack && (
        <LinkButton
          label={compact ? `Open in ${app.name}` : app.name}
          icon={app.icon}
          variant={primary ? 'primary' : compact ? 'quiet' : 'default'}
          small
          iconOnly={compact}
          to={t.slack}
        />
      )}
      {t.t3 && (
        <LinkButton label={compact ? 'Open in T3' : 'T3'} icon="chat" variant="quiet" small iconOnly={compact} to={t.t3} />
      )}
    </>
  );
}

/** Tasks waiting on the owner that are answered in the chat app (questions), under the Needs you heading
 * (Approvals); `shown`: the tasks whose decision is already a card there. */
export function WaitingTasks({ tasks, shown }: { tasks: Task[]; shown?: Set<string> }) {
  const now = useNow(15_000);
  const waiting = tasks.filter((t) => t.status === 'waiting' && !shown?.has(t.id));
  if (!waiting.length) return null;
  return (
    <section {...stylex.props(styles.attention)} aria-label="Answered in the chat app">
      <List>
        {waiting.map((t, i) => (
          <Appear key={t.id} i={i}>
            <Row
              lead={<IconBox icon={WAITING[t.waiting]?.icon ?? 'alert'} tone="warn" />}
              title={t.title}
              detail={`${WAITING[t.waiting]?.label ?? 'Needs you'}${t.requester ? ` · ${taskWho(t)}` : ''}`}
              meta={t.startedAt ? <Mono>started {ago(t.startedAt, now)}</Mono> : undefined}
              actions={<TaskLinks t={t} primary />}
            />
          </Appear>
        ))}
      </List>
    </section>
  );
}

/** What runs this second, each with a ticking stopwatch and a dashed line running under it; paused ones say when
 * they resume. */
export function WorkingTasks({ tasks, name, pinned }: { tasks: Task[]; name: string; pinned?: { base: string } }) {
  const now = useNow(1000);
  const app = useChatApp();
  // pinned over History: those waiting on you too, each opening its own page, and nothing when nothing runs
  const working = tasks.filter((t) => t.status === 'working' || t.status === 'paused' || (!!pinned && t.status === 'waiting'));
  const paused = working.filter((t) => t.status === 'paused').length;
  const waiting = working.filter((t) => t.status === 'waiting').length;
  const running = working.length - paused - waiting;
  const sub = [
    running && `${plural(running, 'task')} in progress, live`,
    waiting && `${waiting} waiting on you`,
    paused && `${paused} paused for the usage limit`,
  ]
    .filter(Boolean)
    .join(' · ');
  if (pinned && !working.length) return null;
  return (
    <Section title="Working now" icon="bot" sub={sub || undefined}>
      <Card>
        {working.length ? (
          <List>
            {working.map((t, i) => (
              <Appear key={t.id} i={i}>
                <div {...stylex.props(styles.live)}>
                  <IconBox icon={t.poll ? 'poll' : (KIND_ICON[t.kind] ?? 'bot')} tone={t.status === 'paused' ? 'warn' : 'info'} />
                  <div {...stylex.props(styles.liveBody)}>
                    {pinned ? (
                      <Link to={`${pinned.base}/cases/${encodeURIComponent(t.id)}`} {...stylex.props(styles.liveTitle)}>
                        {t.title}
                      </Link>
                    ) : (
                      <Peek tip={t.title} look={styles.liveTitle}>
                        {t.title}
                      </Peek>
                    )}
                    <div {...stylex.props(styles.liveMeta)}>
                      {t.poll ? slackPlain(t.outcome) : `${capitalize(t.kind)} · ${taskWho(t)}`}
                    </div>
                  </div>
                  {t.status === 'waiting' ? (
                    <span {...stylex.props(styles.paused, styles.liveTime)}>
                      <Icon name="alert" size={14} />
                      Waiting on you
                    </span>
                  ) : t.status === 'paused' ? (
                    <Peek
                      tip="Stopped by the usage limit; T3 picks it up again on its own"
                      look={[styles.paused, styles.liveTime]}
                    >
                      <Icon name="clock" size={14} />
                      Paused · {resumesLabel(t.resumesAt, now)}
                    </Peek>
                  ) : (
                    <span {...stylex.props(styles.timer, styles.liveTime)}>
                      {t.startedAt ? `running ${duration(now - t.startedAt)}` : 'running'}
                      <Blink />
                    </span>
                  )}
                  <span {...stylex.props(styles.links)}>
                    <TaskLinks t={t} compact />
                  </span>
                  {t.status === 'working' && <LiveLine />}
                </div>
              </Appear>
            ))}
          </List>
        ) : (
          <Empty
            icon="bot"
            title="Nothing running right now"
            text={`Tag @${name} in ${app.name} to hand it a task; it shows up here live.`}
          />
        )}
      </Card>
    </Section>
  );
}

export function TaskTable({ name, now, views }: { name: string; now: number; views?: SectionViews }) {
  const app = useChatApp();
  const wide = useWide();
  const [kind, setKind] = useState<TaskKindFilter>('all');
  const [outcome, setOutcome] = useState<TaskOutcome>('any');
  const [who, setWho] = useState('*');
  const [page, setPage] = useState(0);
  // the hub counts every task in its database and sends one page: never every task
  const d = useCompanionTasks(name, { kind, outcome, who, page, limit: PAGE }).data;
  if (!d) return <Loading />;
  const pick =
    <V extends string>(set: (v: V) => void) =>
    (v: string) => {
      set(v as V);
      setPage(0);
    };
  const kinds = TASK_KINDS.map((k) => ({ ...k, count: d.counts.kind[k.value] }));
  const people = askers(d.counts.who);
  const filtered = kind !== 'all' || outcome !== 'any' || who !== '*';
  return (
    <Section
      title="Tasks"
      views={views}
      icon="log"
      sub="Everything it took on, with who asked and how it went."
      right={
        <Inline gap="md">
          {/* on a phone the page's tabs are its one segmented row: the kind is a dropdown there */}
          {wide ? (
            <Segments label="Kind" value={kind} options={kinds} onChange={pick<TaskKindFilter>(setKind)} />
          ) : (
            <Select
              label="Kind"
              value={kind}
              options={kinds.map((k) => ({ value: k.value, label: `${k.value === 'all' ? 'All kinds' : k.label} · ${k.count}` }))}
              onChange={pick<TaskKindFilter>(setKind)}
            />
          )}
          <Select
            label="Outcome"
            value={outcome}
            options={TASK_OUTCOMES.map((o) => ({ value: o.value, label: `${o.label} · ${d.counts.outcome[o.value]}` }))}
            onChange={pick<TaskOutcome>(setOutcome)}
          />
          {people.length > 2 && <Select label="Asked by" value={who} options={people} onChange={pick(setWho)} />}
          <Pager page={d.page} pages={Math.max(1, Math.ceil(d.total / PAGE))} setPage={setPage} />
        </Inline>
      }
    >
      <Card>
        {d.tasks.length === 0 && !filtered ? (
          <Empty title="No tasks yet" text={`Tag the companion in ${app.name} to give it one.`} icon="bot" />
        ) : d.tasks.length === 0 ? (
          <Empty title="Nothing here" text="No task matches these filters." icon="filter" />
        ) : (
          <HScroll>
            <Table
              head={
                <>
                  <Th>Task</Th>
                  <Th>Status</Th>
                  <Th wide>Started</Th>
                  <Th num wide>
                    Took
                  </Th>
                  <Th />
                </>
              }
            >
              {d.tasks.map((t) => (
                <TaskRow key={t.id} t={t} now={now} />
              ))}
            </Table>
          </HScroll>
        )}
      </Card>
    </Section>
  );
}

function TaskRow({ t, now }: { t: Task; now: number }) {
  const [label, tone] = TASK_PILL[t.status] ?? [t.status, 'idle'];
  const took = taskAge(t, now);
  const going = t.status === 'working' || t.status === 'waiting';
  return (
    <Tr>
      <Td>
        <div {...stylex.props(styles.title)}>{t.title}</div>
        <div {...stylex.props(styles.detail)}>
          <Icon name={KIND_ICON[t.kind] ?? 'chat'} size={13} />
          <span>
            {capitalize(t.kind)} · {taskWho(t)}
            {t.outcome && (
              <>
                {' · '}
                <Markdown text={t.outcome} inline />
              </>
            )}
            {t.status === 'paused' ? ` · ${resumesLabel(t.resumesAt, now)}` : ''}
          </span>
        </div>
        {t.status === 'working' && <LiveLine inline />}
      </Td>
      <Td fit>
        <Pill tone={tone} dot={going}>
          {label}
        </Pill>
      </Td>
      <Td wide fit>
        <span {...stylex.props(styles.meta)}>
          <When t={t.startedAt} />
        </span>
      </Td>
      <Td num wide>
        {took && <span {...stylex.props(styles.meta)}>{took}</span>}
      </Td>
      <Td num>
        <Inline gap="xs" end nowrap>
          <TaskLinks t={t} compact />
        </Inline>
      </Td>
    </Tr>
  );
}
