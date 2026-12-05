import * as stylex from '@stylexjs/stylex';
import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useJob, useJobs } from '../api/queries';
import type { HeldUpdate, HubJob, JobAction, JobQueue, JobSchedule, JobsPage } from '../api/types';
import { useAct } from '../api/useAct';
import { Screen } from '../app/Screen';
import { plural } from '../lib/format';
import {
  ACTION_LOOK,
  DONE_SHOWN,
  actionsFor,
  filtered,
  GROUPS,
  clockAt,
  groupOf,
  grouped,
  jobKey,
  kindLabel,
  lastRun,
  parseJobKey,
  repeats,
  stateWords,
  timeline,
  when,
  type JobGroup,
} from '../lib/jobs';
import { useWide } from '../lib/useMedia';
import { useNow } from '../lib/useNow';
import { colors, font, space, text } from '../theme/tokens.stylex';
import { Button, Pressable } from '../ui/Button';
import { Card, CardBody } from '../ui/Card';
import { Check } from '../ui/controls';
import { Sheet } from '../ui/Dialog';
import { FloatBar, FloatButton, WideOnly } from '../ui/FloatBar';
import { Icon } from '../ui/Icon';
import { Inline, Stack } from '../ui/layout';
import { MoreMenu, PickMenu } from '../ui/Menu';
import { Callout, Empty, EmptyCard, FoldSection, PageHead, Section } from '../ui/page';
import { IconBox, List, Row } from '../ui/Row';
import type { Tone } from '../ui/status';
import { KeyValues } from '../ui/text';
import { When } from '../ui/When';

const styles = stylex.create({
  open: {
    display: 'block',
    width: '100%',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontWeight: 500,
    textAlign: 'start',
    cursor: 'pointer',
    overflowWrap: 'anywhere',
  },
  where: { color: colors.faint },
  link: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    color: colors.accent,
    fontWeight: 500,
    textDecoration: { default: 'none', ':hover': 'underline' },
    // a finger-sized target on a phone, the line's height unchanged
    paddingBlock: 6,
    marginBlock: -6,
  },
  log: {
    margin: 0,
    maxHeight: 280,
    overflow: 'auto',
    fontFamily: font.mono,
    fontSize: text.sm,
    color: colors.muted,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  longLog: { maxHeight: 'none' },
  trail: { fontSize: text.sm, color: colors.faint },
  filters: { paddingBlockEnd: space.md },
});

const TONE: Record<JobGroup, Tone> = {
  running: 'info',
  waiting: 'idle',
  delayed: 'warn',
  retrying: 'warn',
  failed: 'bad',
  done: 'ok',
};

// a state that looks unlike the rest of its group
const ICON_OF: Partial<Record<HubJob['state'], string>> = { paused: 'pause', cancelling: 'x', cancelled: 'x' };

const GROUP_SUB: Partial<Record<JobGroup, string>> = {
  waiting: 'Next in line, or held until someone resumes them.',
  delayed: 'Each waits on something (the usage limit, a set time) and starts by itself.',
  retrying: 'A try failed; the next one comes by itself.',
  failed: 'Out of tries. Retry once what stopped it is fixed.',
  done: `The ${DONE_SHOWN} most recent.`,
};

interface Ref {
  source: string;
  queue: string;
  id: string;
}

// the words of a cancel's confirm: what stops, and that it is not added again
function cancelAsk(jobs: HubJob[]) {
  const running = jobs.some((j) => j.state === 'active');
  const what = jobs.length === 1 ? `“${jobs[0]?.title ?? ''}”` : plural(jobs.length, 'job');
  const stops = !running
    ? ''
    : jobs.length === 1
      ? 'It is told to stop, with its chat or process, and shows Cancelling until it has. '
      : 'A running one is told to stop, with its chat or process, and shows Cancelling until it has. ';
  return {
    text: `Cancel ${what}? ${stops}A cancelled job is never run again.`,
    action: jobs.length === 1 ? 'Cancel job' : `Cancel ${jobs.length}`,
    keep: 'Keep',
    danger: true,
  };
}

function useJobAct() {
  const act = useAct();
  return (j: HubJob, action: JobAction) =>
    act(
      '/api/jobs/act',
      { source: j.source, queue: j.queue, id: j.id, action },
      action === 'cancel' ? { confirm: cancelAsk([j]) } : {},
    );
}

export function Jobs() {
  const query = useJobs();
  return (
    <Screen title="Jobs" query={query}>
      {(d) => <Page d={d} />}
    </Screen>
  );
}

function Page({ d }: { d: JobsPage }) {
  const [params, setParams] = useSearchParams();
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const set = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: k !== 'job' });
  };
  const f = {
    where: params.get('where') ?? '',
    kind: params.get('kind') ?? '',
    group: (params.get('state') ?? '') as JobGroup | '',
  };
  const shown = filtered(d.jobs, f);
  const groups = grouped(shown);
  const owned = d.jobs.some((j) => j.owned && actionsFor(j).length > 0);
  const toggle = (j: HubJob) => {
    const next = new Set(picked);
    if (next.has(jobKey(j))) next.delete(jobKey(j));
    else next.add(jobKey(j));
    setPicked(next);
  };
  const stopPicking = () => {
    setPicking(false);
    setPicked(new Set());
  };
  const down = d.sources.filter((s) => !s.reachable);
  const paused = d.queues.filter((q) => q.paused);
  const filtering = !!(f.where || f.kind || f.group);
  return (
    <>
      <PageHead
        title="Jobs"
        sub="What agentlab runs in the background: reviews, Docket steps, chats waiting out the usage limit, updates and cleanups. Cancel, pause or retry any of yours."
        right={
          owned && (
            <Button
              label={picking ? 'Done' : 'Select'}
              icon={picking ? undefined : 'multiple'}
              small
              variant={picking ? 'primary' : 'default'}
              onClick={
                picking
                  ? stopPicking
                  : () => {
                      setPicking(true);
                    }
              }
            />
          )
        }
        beside
      />
      {down.map((s) => (
        <Callout key={s.key} tone="warn" icon="alert" title={`${s.label} isn't answering`}>
          Its jobs show once it is back.
        </Callout>
      ))}
      {paused.map((q) => (
        <PausedQueue key={`${q.source}|${q.name}`} q={q} />
      ))}
      {d.jobs.length > 0 && <Filters d={d} f={f} set={set} />}
      {groups.map(([g, jobs]) => {
        const look = GROUPS.find((x) => x.key === g);
        return (
          <Section key={g} title={`${look?.title ?? g} · ${jobs.length}`} icon={look?.icon} sub={GROUP_SUB[g]} named>
            <Card>
              <List>
                {jobs.map((j) => (
                  <JobRow
                    key={jobKey(j)}
                    j={j}
                    picking={picking}
                    picked={picked.has(jobKey(j))}
                    onPick={() => {
                      toggle(j);
                    }}
                    onOpen={() => {
                      set('job', jobKey(j));
                    }}
                  />
                ))}
              </List>
            </Card>
          </Section>
        );
      })}
      {!d.jobs.length && (
        <EmptyCard
          icon="check"
          title="Nothing in the background"
          text="Reviews, Docket steps, chats waiting out the usage limit, updates and cleanups show here while they wait, run or fail."
        />
      )}
      {d.jobs.length > 0 && !shown.length && (
        <Card>
          <Empty
            icon="filter"
            title={filtering ? 'No jobs match' : 'No jobs'}
            text="Nothing here fits these filters."
            action={
              <Button
                label="Clear filters"
                small
                onClick={() => {
                  setParams(new URLSearchParams(), { replace: true });
                }}
              />
            }
          />
        </Card>
      )}
      {!!d.held?.length && (
        <Held
          list={d.held}
          open={params.get('held')}
          onOpen={(name) => {
            set('held', name);
          }}
        />
      )}
      {d.schedules.length > 0 && <Schedules list={d.schedules} />}
      {d.queues.length > 0 && <Queues list={d.queues} />}
      <Detail
        at={parseJobKey(params.get('job'))}
        onClose={() => {
          set('job', '');
        }}
      />
      {picking && (
        <Bulk
          jobs={d.jobs.filter((j) => picked.has(jobKey(j)))}
          onDone={stopPicking}
          onClear={() => {
            setPicked(new Set());
          }}
        />
      )}
    </>
  );
}

function Filters({
  d,
  f,
  set,
}: {
  d: JobsPage;
  f: { where: string; kind: string; group: JobGroup | '' };
  set: (k: string, v: string) => void;
}) {
  const where = [...new Map(d.jobs.map((j) => [j.source, j.sourceLabel])).entries()];
  const kinds = [...new Set(d.jobs.map((j) => j.name))].toSorted();
  const groups = GROUPS.filter((g) => d.jobs.some((j) => groupOf(j) === g.key));
  const whereLabel = where.find(([k]) => k === f.where)?.[1];
  const groupLabel = GROUPS.find((g) => g.key === f.group)?.title;
  return (
    <div {...stylex.props(styles.filters)}>
      <Inline gap="xs">
        {where.length > 1 && (
          <PickMenu
            label={whereLabel ?? 'Everywhere'}
            icon="agents"
            value={f.where}
            options={[{ value: '', label: 'Everywhere' }, ...where.map(([value, label]) => ({ value, label }))]}
            onChange={(v) => {
              set('where', v);
            }}
          />
        )}
        {kinds.length > 1 && (
          <PickMenu
            label={f.kind ? kindLabel(f.kind) : 'Every kind'}
            icon="tag"
            value={f.kind}
            options={[{ value: '', label: 'Every kind' }, ...kinds.map((k) => ({ value: k, label: kindLabel(k) }))]}
            onChange={(v) => {
              set('kind', v);
            }}
          />
        )}
        <PickMenu
          label={groupLabel ?? 'Any state'}
          icon="filter"
          value={f.group}
          options={[{ value: '', label: 'Any state' }, ...groups.map((g) => ({ value: g.key, label: g.title }))]}
          onChange={(v) => {
            set('state', v);
          }}
        />
      </Inline>
    </div>
  );
}

function JobRow({
  j,
  picking,
  picked,
  onPick,
  onOpen,
}: {
  j: HubJob;
  picking: boolean;
  picked: boolean;
  onPick: () => void;
  onOpen: () => void;
}) {
  const act = useJobAct();
  const now = useNow(30_000) * 1000;
  const g = groupOf(j);
  const [first, ...rest] = actionsFor(j);
  const look = GROUPS.find((x) => x.key === g);
  const pickable = picking && actionsFor(j).length > 0;
  const kind = kindLabel(j.name);
  return (
    <Row
      lead={
        pickable ? (
          <Check on={picked} label={`Select ${j.title}`} onToggle={onPick} />
        ) : (
          <IconBox icon={ICON_OF[j.state] ?? look?.icon ?? 'clock'} tone={j.state === 'cancelled' ? 'idle' : TONE[g]} />
        )
      }
      title={
        <Pressable look={styles.open} onClick={pickable ? onPick : onOpen}>
          {j.title}
        </Pressable>
      }
      detail={
        <>
          {stateWords(j, now)}
          {' · '}
          {timeline(j, now)}
          <span {...stylex.props(styles.where)}>
            {' · '}
            {j.sourceLabel}
            {j.title !== kind && ` · ${kind}`}
            {!j.owned && ' · status only'}
          </span>
          {j.link && (
            <>
              {' · '}
              <JobLinkTo link={j.link} />
            </>
          )}
        </>
      }
      live={j.state === 'active'}
      actions={
        !picking &&
        first && (
          <Inline gap="xs" nowrap>
            <Button
              label={ACTION_LOOK[first].label}
              icon={ACTION_LOOK[first].icon}
              small
              variant={first === 'cancel' ? 'danger' : 'default'}
              onClick={() => act(j, first)}
            />
            <MoreMenu
              label={`More for ${j.title}`}
              entries={[
                ...rest.map((a) => ({
                  label: ACTION_LOOK[a].label,
                  icon: ACTION_LOOK[a].icon,
                  danger: a === 'cancel',
                  onSelect: () => act(j, a),
                })),
                { label: 'Details', icon: 'info', onSelect: onOpen },
              ]}
            />
          </Inline>
        )
      }
    />
  );
}

// what the job is for: its T3 chat (in the T3 app), its PR or its Docket card
function JobLinkTo({ link }: { link: { label: string; href: string } }) {
  const path = hubPath(link.href);
  return path ? (
    <Link to={path} {...stylex.props(styles.link)}>
      {link.label}
    </Link>
  ) : (
    <a href={link.href} target="_blank" rel="noopener" {...stylex.props(styles.link)}>
      {link.label}
      <Icon name="ext" size={12} />
    </a>
  );
}

// a link into the hub itself (a Docket card) stays in the app
function hubPath(href: string): string | null {
  if (href.startsWith('/')) return href;
  try {
    const url = new URL(href);
    return url.origin === window.location.origin ? `${url.pathname}${url.search}` : null;
  } catch {
    return null;
  }
}

function PausedQueue({ q }: { q: JobQueue }) {
  const act = useAct();
  const last = q.audit.at(-1);
  return (
    <Callout
      tone="info"
      icon="pause"
      title={`${q.sourceLabel}: its ${q.name} jobs are paused`}
      action={
        <Button
          label="Resume"
          icon="play"
          small
          onClick={() => act('/api/jobs/queue', { source: q.source, queue: q.name, action: 'resume' })}
        />
      }
    >
      Nothing new starts until it is resumed{last ? ` (paused by ${last.by})` : ''}. What runs now goes on.
    </Callout>
  );
}

// "oxlint-tsgolint 7.0.2009" from npm:oxlint-tsgolint and its version (an image's tag only)
function heldName(h: HeldUpdate): string {
  const name = h.name.includes(':') ? h.name.slice(h.name.indexOf(':') + 1) : h.name;
  const version = h.version.split('@')[0] ?? h.version;
  return `${name} ${version.includes(':') ? version.slice(version.lastIndexOf(':') + 1) : version}`;
}

function heldWhy(h: HeldUpdate, now: number): string {
  const error = (h.error ?? `It failed the ${h.check} check`).replace(/\.?$/, '.');
  if (h.rolledBack) return `${error} Rolled back after the update; the version before it runs.`;
  const next = h.retryAt ? `, ${when(h.retryAt, now)},` : '';
  return `${error} Tried again at the next dependency run${next} once agentlab is updated or a newer version is out.`;
}

// Updates the dependency job held back: why, in a sentence, and the check's whole log a tap away.
function Held({ list, open, onOpen }: { list: HeldUpdate[]; open: string | null; onOpen: (name: string) => void }) {
  const wide = useWide();
  const now = useNow(60_000) * 1000;
  const shown = list.find((h) => h.name === open);
  const [kept, setKept] = useState(shown);
  if (shown && shown !== kept) setKept(shown);
  return (
    <Section title={`Held back · ${list.length}`} icon="alert" sub="Updates a check failed, so they were not taken." named>
      <Card>
        <List>
          {list.map((h) => (
            <Row
              key={h.name}
              icon={h.rolledBack ? 'alert' : 'refresh'}
              tone={h.rolledBack ? 'warn' : 'idle'}
              title={
                <Pressable
                  look={styles.open}
                  onClick={() => {
                    onOpen(h.name);
                  }}
                >
                  {heldName(h)}
                </Pressable>
              }
              detail={heldWhy(h, now)}
              actions={
                <Button
                  label="Log"
                  icon="log"
                  small
                  onClick={() => {
                    onOpen(h.name);
                  }}
                />
              }
            />
          ))}
        </List>
      </Card>
      <Sheet
        open={!!shown}
        onOpenChange={(o) => {
          if (!o) onOpen('');
        }}
        label={kept ? `${heldName(kept)} held back` : 'Held back'}
        side={wide}
      >
        {kept && (
          <Stack gap="lg">
            <Callout tone={kept.rolledBack ? 'warn' : 'info'} icon="alert" title="Why it was not taken">
              {heldWhy(kept, now)}
            </Callout>
            <KeyValues
              items={[
                ['Check', kept.check],
                ['Held since', clockAt(kept.at, now)],
                ...(kept.retryAt && !kept.rolledBack ? [['Next run', clockAt(kept.retryAt, now)] as [string, string]] : []),
              ]}
            />
            {kept.log && (
              <Section title="Log" icon="log">
                <Card>
                  <CardBody>
                    <pre {...stylex.props(styles.log, styles.longLog)}>{kept.log}</pre>
                  </CardBody>
                </Card>
              </Section>
            )}
          </Stack>
        )}
      </Sheet>
    </Section>
  );
}

const scheduleTitle = (s: JobSchedule) => s.title ?? kindLabel(s.name);

function Schedules({ list }: { list: JobSchedule[] }) {
  const act = useAct();
  const now = useNow(60_000) * 1000;
  const post = (s: JobSchedule, action: string) =>
    act('/api/jobs/schedule', { source: s.source, queue: s.queue, name: s.name, action });
  return (
    <Section
      title="Schedules"
      icon="calendar"
      sub="What runs by itself, when next, and how its last run went. A run shows above only while it runs or once it failed."
      named
    >
      <Card>
        <List>
          {list.map((s) => (
            <Row
              key={`${s.source}|${s.queue}|${s.name}`}
              icon={s.paused ? 'pause' : s.last?.ok === false ? 'alert' : 'calendar'}
              tone={s.paused ? 'warn' : s.last?.ok === false ? 'bad' : 'idle'}
              title={scheduleTitle(s)}
              detail={
                <>
                  {repeats(s)}
                  {s.paused ? ' · paused' : s.next ? ` · next ${when(s.next, now)}` : ''}
                  {` · ${lastRun(s.last, now)}`}
                  <span {...stylex.props(styles.where)}> · {s.sourceLabel}</span>
                </>
              }
              actions={
                <Inline gap="xs" nowrap>
                  <Button label="Run now" icon="next" small onClick={() => post(s, 'run-now')} />
                  <MoreMenu
                    label={`More for ${scheduleTitle(s)}`}
                    entries={[
                      s.paused
                        ? { label: 'Resume', icon: 'play', onSelect: () => post(s, 'resume') }
                        : { label: 'Pause', icon: 'pause', onSelect: () => post(s, 'pause') },
                    ]}
                  />
                </Inline>
              }
            />
          ))}
        </List>
      </Card>
    </Section>
  );
}

function Queues({ list }: { list: JobQueue[] }) {
  const act = useAct();
  const count = (q: JobQueue) => Object.entries(q.counts).filter(([, n]) => n > 0);
  return (
    <FoldSection title="Queues" icon="layers" sub="Pause one to start nothing new in it." count={list.length}>
      <List>
        {list.map((q) => (
          <Row
            key={`${q.source}|${q.name}`}
            icon={q.paused ? 'pause' : 'layers'}
            tone={q.paused ? 'warn' : 'idle'}
            title={`${q.sourceLabel} · ${q.name}`}
            detail={
              count(q)
                .map(([s, n]) => `${n} ${s}`)
                .join(' · ') || 'Empty'
            }
            actions={
              <Button
                label={q.paused ? 'Resume' : 'Pause'}
                icon={q.paused ? 'play' : 'pause'}
                small
                onClick={() =>
                  act(
                    '/api/jobs/queue',
                    { source: q.source, queue: q.name, action: q.paused ? 'resume' : 'pause' },
                    q.paused
                      ? {}
                      : {
                          confirm: {
                            text: `Pause ${q.sourceLabel}'s ${q.name} jobs? Nothing new starts until you resume them; what runs now goes on.`,
                            action: 'Pause',
                          },
                        },
                  )
                }
              />
            }
          />
        ))}
      </List>
    </FoldSection>
  );
}

function Detail({ at, onClose }: { at: Ref | null; onClose: () => void }) {
  const wide = useWide();
  const query = useJob(at);
  // the last one stays on the sheet while it closes
  const [kept, setKept] = useState(query.data);
  if (query.data && query.data !== kept) setKept(query.data);
  return (
    <Sheet
      open={at !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label={kept?.job.title ?? 'Job'}
      side={wide}
    >
      {kept ? (
        <DetailBody j={kept.job} log={kept.log} onClose={onClose} />
      ) : query.error ? (
        <Empty icon="alert" title="Could not load this job" text={query.error.message} />
      ) : (
        <Empty icon="clock" title="Loading…" />
      )}
    </Sheet>
  );
}

function DetailBody({ j, log, onClose }: { j: HubJob; log: string[]; onClose: () => void }) {
  const act = useJobAct();
  const now = useNow(30_000) * 1000;
  const g = groupOf(j);
  // in the viewer's own time, never "just now": when it was queued is set apart from when it starts
  const s = (ms: number) => clockAt(ms, now);
  const items: [string, ReactNode][] = [
    // a failure's reason is in its own box above
    ['State', g === 'failed' ? `Failed after ${plural(j.attempt, 'try', 'tries')}` : stateWords(j, now)],
  ];
  if (j.link) items.push(['For', <JobLinkTo key="link" link={j.link} />]);
  items.push(['Where', j.sourceLabel], ['Kind', kindLabel(j.name)], ['Tries', `${j.attempt} of ${j.attempts}`]);
  items.push(['Queued', s(j.createdAt)]);
  if (j.nextTryAt && (g === 'delayed' || g === 'retrying')) items.push([g === 'delayed' ? 'Starts' : 'Next try', s(j.nextTryAt)]);
  if (j.startedAt) items.push(['Started', s(j.startedAt)]);
  if (j.finishedAt) items.push(['Ended', s(j.finishedAt)]);
  const audit = j.audit ?? [];
  return (
    <Stack gap="lg">
      {!j.owned && (
        <Callout tone="info" icon="lock" title="Status only">
          Someone else's job: what kind it is and where it stands, never what it is about.
        </Callout>
      )}
      {j.owned && g === 'failed' && j.failedReason && (
        <Callout tone="bad" icon="alert" title="Why it failed">
          {j.failedReason}
        </Callout>
      )}
      <KeyValues items={items} />
      {actionsFor(j).length > 0 && (
        <Inline gap="xs">
          {actionsFor(j).map((a) => (
            <Button
              key={a}
              label={ACTION_LOOK[a].label}
              icon={ACTION_LOOK[a].icon}
              small
              variant={a === 'cancel' ? 'danger' : 'default'}
              onClick={async () => {
                if ((await act(j, a)) && (a === 'dismiss' || a === 'cancel')) onClose();
              }}
            />
          ))}
        </Inline>
      )}
      {audit.length > 0 && (
        <Section title="What was done" icon="history">
          <Card>
            <List>
              {audit.toReversed().map((e) => (
                <Row
                  key={`${e.at}-${e.what}`}
                  title={e.why ? `${e.what}: ${e.why}` : e.what}
                  detail={<span {...stylex.props(styles.trail)}>{e.by === 'agentlab' ? 'agentlab itself' : e.by}</span>}
                  meta={<When t={e.at / 1000} />}
                />
              ))}
            </List>
          </Card>
        </Section>
      )}
      {log.length > 0 && (
        <Section title="Log" icon="log">
          <Card>
            <CardBody>
              <pre {...stylex.props(styles.log)}>{log.join('\n')}</pre>
            </CardBody>
          </Card>
        </Section>
      )}
    </Stack>
  );
}

const BULK: JobAction[] = ['cancel', 'pause', 'resume', 'run-now', 'retry'];

function Bulk({ jobs, onDone, onClear }: { jobs: HubJob[]; onDone: () => void; onClear: () => void }) {
  const act = useAct();
  if (!jobs.length) return null;
  // only what applies to at least one of them; the hub says which it could not do
  const can = BULK.filter((a) => jobs.some((j) => actionsFor(j).includes(a)));
  const run = async (action: JobAction) => {
    const body = { action, jobs: jobs.map((j) => ({ source: j.source, queue: j.queue, id: j.id })) };
    const ok = await act('/api/jobs/bulk', body, action === 'cancel' ? { confirm: cancelAsk(jobs) } : {});
    if (ok) onDone();
  };
  return (
    <FloatBar
      label="Selected jobs"
      lead={
        <>
          {jobs.length}
          <WideOnly>{jobs.length === 1 ? 'job' : 'jobs'} selected</WideOnly>
        </>
      }
    >
      {can.map((a) => (
        <FloatButton key={a} label={ACTION_LOOK[a].label} icon={ACTION_LOOK[a].icon} onClick={() => run(a)} />
      ))}
      <FloatButton label="Clear" icon="minus" onClick={onClear} />
    </FloatBar>
  );
}
