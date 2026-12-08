import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useCompanionPoll, usePullsRefresh } from '../../../shared/api/queries';
import type { Companion, Pull, PullReview, ReviewDetail } from '@agentlab/core/hub-companions';
import { resumesLabel, SIGNIN_LABEL } from '../../../shared/utils/companion';
import { ago, capitalize, plural, thousands } from '../../../shared/utils/format';
import {
  arrange,
  FILTERS,
  grouped,
  outdated,
  planLine,
  SORTS,
  sizeLine,
  type PullFilter,
  type PullSort,
} from '../utils/pulls';
import {
  EmptyState,
  Group,
  Icon,
  Progress,
  Row,
  SearchField,
  Spinner,
  Status,
  type Tone,
  BarButton,
  ChipMenu,
  Console,
  GlyphTile,
  Inline,
  link,
  PageSheet,
  press,
  RowMenu,
  Screen,
  Stack,
  Text,
} from '@agentlab/ui';
import { Markdown } from '../../../shared/components/Markdown';
import { useAct } from '../../../shared/hooks/act';
import { stopLabel, useStopTask } from '../../tasks';

const PAGE = 10;

/** A review's outcome in a few words, and its tone: its worst finding, then QA. */
function verdict(r: PullReview): [string, Tone] {
  const c = r.counts;
  const qa = c?.qa === 'pass' ? ' · QA ✓' : c?.qa === 'fail' ? ' · QA ✗' : c?.qa === 'partial' ? ' · QA partial' : '';
  if (!c) return ['Reviewed', 'idle'];
  if (c.blocking) return [`${c.blocking} blocking${qa}`, 'bad'];
  if (c.findings) return [`${plural(c.findings, 'finding')}${qa}`, 'warn'];
  if (c.open) return [`${c.open} still open${qa}`, 'warn'];
  return [`Clean${qa}`, 'ok'];
}

interface ReviewWord {
  /** One or two words, leading the detail line. */
  word: string;
  tone: Tone;
  live?: boolean;
  toned?: boolean;
  /** The rest, first in the detail line: "2 of 3", "QA ✓", "new commits". */
  more: string[];
}

/** Where its review stands. */
function reviewWord(p: Pull, starting: boolean): ReviewWord | null {
  const r = p.review;
  if (starting) return { word: 'Starting…', tone: 'info', live: true, more: [] };
  if (!r) return null;
  const place = r.run && !r.run.done ? [`${r.run.n} of ${r.run.of}`] : [];
  if (r.status === 'queued') return { word: 'Queued', tone: 'idle', more: place };
  if (r.status === 'paused' && r.signin) return { word: capitalize(SIGNIN_LABEL), tone: 'warn', toned: true, more: [] };
  if (r.status === 'paused') return { word: 'Paused', tone: 'warn', more: [resumesLabel(r.resumes_at)] };
  if (r.status === 'waiting') return { word: 'Needs you', tone: 'warn', toned: true, more: place };
  if (r.status === 'working') return { word: 'Reviewing', tone: 'info', live: true, more: place };
  if (r.status !== 'done') return { word: r.status === 'failed' ? 'Review failed' : 'Stopped', tone: 'bad', more: [] };
  const [word = '', ...rest] = verdict(r)[0].split(' · ');
  return { word, tone: verdict(r)[1], more: [...rest, ...(outdated(p) ? ['new commits'] : [])] };
}

/** `agent`: the companion's agent when the viewer owns it, who may watch a PR through its release; '' otherwise. */
function PullRow({ p, name, agent, onOpen }: { p: Pull; name: string; agent: string; onOpen: () => void }) {
  const act = useAct();
  const r = p.review;
  // the review task shown at click time; "Starting…" until a newer one is queued or running
  const [clickedOver, setClickedOver] = useState<string | null>(null);
  const starting = clickedOver !== null && r?.status !== 'queued' && (r?.task ?? '') === clickedOver;
  useCompanionPoll(name, starting, () => {
    setClickedOver(null);
  });
  const start = async () => {
    setClickedOver(r?.task ?? '');
    if (!(await act(`/api/companions/${name}/review`, { pr: p.id }, { quiet: true }))) setClickedOver(null);
  };
  const going =
    r && (r.status === 'queued' || r.status === 'working' || r.status === 'waiting' || r.status === 'paused');
  const ci =
    p.ci === 'passing'
      ? 'checks pass'
      : p.ci === 'failing'
        ? 'checks fail'
        : p.ci === 'running'
          ? 'checks running'
          : '';
  const state = reviewWord(p, starting);
  return (
    <Row
      icon={<GlyphTile icon="branch" tone={p.outcome === 'blocking' ? 'bad' : p.draft ? undefined : 'info'} />}
      title={p.title}
      // the review's state leads the line: at the end it took a phone's room from the title
      detail={
        <>
          {state && (
            <>
              <Status tone={state.tone} live={state.live} toned={state.toned}>
                {state.word}
              </Status>
              {' · '}
            </>
          )}
          {[
            ...(state?.more ?? []),
            p.draft && 'Draft',
            `#${p.number}`,
            p.author,
            `updated ${ago(Date.parse(p.updated) / 1000)}`,
            `+${thousands(p.additions)} −${thousands(p.deletions)}`,
            ci,
            ...p.labels.map((l) => l.name),
          ]
            .filter(Boolean)
            .join(' · ')}
        </>
      }
      accessory={
        <RowMenu
          label={`#${p.number}: actions`}
          actions={[
            { label: 'Show the review', icon: 'info', onSelect: onOpen, disabled: !r },
            ...(going
              ? []
              : [
                  {
                    label: !r ? 'Review' : outdated(p) ? 'Review the new commits' : 'Review again',
                    icon: 'restart',
                    onSelect: () => void start(),
                  },
                ]),
            ...(r?.t3
              ? [
                  {
                    label: 'Open the review chat',
                    icon: 'terminal',
                    onSelect: () => window.open(r.t3, '_blank', 'noopener'),
                  },
                ]
              : []),
            ...(agent
              ? [
                  {
                    label: 'Watch to production',
                    icon: 'eye',
                    onSelect: () => void act(`/api/agents/${agent}/watches/start`, { pr: p.url }),
                  },
                ]
              : []),
            { label: 'Open on GitHub', icon: 'globe', onSelect: () => window.open(p.url, '_blank', 'noopener') },
          ]}
        />
      }
      render={r ? press(onOpen) : undefined}
    />
  );
}

/** The reviews asked for together: one line and a bar until the last is done. */
function Batch({ items }: { items: Pull[] }) {
  const run = items.flatMap((p) =>
    p.review?.run
      ? [
          {
            ...p.review.run,
            status: p.review.status,
            outcome: p.review.outcome,
            resumes: p.review.resumes_at,
            signin: Boolean(p.review.signin),
            number: p.number,
            title: p.title,
          },
        ]
      : [],
  );
  if (run.length < 2) return null;
  run.sort((a, b) => a.n - b.n);
  const done = run.filter((r) => r.done).length;
  const all = done === run.length;
  const current = run.find((r) => !r.done && (r.status === 'working' || r.status === 'waiting'));
  const paused = run.filter((r) => !r.done && r.status === 'paused');
  const next = run.find((r) => !r.done && r.status === 'queued');
  const resumes = Math.max(0, ...paused.map((r) => r.resumes ?? 0));
  const now = all
    ? 'Each result is on its pull request below'
    : current
      ? `Now #${current.number} ${current.title}`
      : paused.length
        ? `${paused.length} paused · ${paused.some((r) => r.signin) ? SIGNIN_LABEL : resumesLabel(resumes)}`
        : next
          ? `#${next.number}: ${next.outcome.toLowerCase()}`
          : 'Starting the next review';
  return (
    <Group>
      <Row
        icon={
          all ? <GlyphTile icon="check" tone="ok" /> : current ? <Spinner /> : <GlyphTile icon="clock" tone="warn" />
        }
        title={
          <Progress
            value={Math.round((100 * done) / run.length)}
            label={
              all
                ? `All ${run.length} reviews done`
                : `Reviewing ${plural(run.length, 'pull request')} · ${done} of ${run.length} done`
            }
          />
        }
        detail={now}
      />
    </Group>
  );
}

function PullGroup({
  title,
  items,
  name,
  agent,
  onOpen,
}: {
  title: string;
  items: Pull[];
  name: string;
  agent: string;
  onOpen: (p: Pull) => void;
}) {
  const [shown, setShown] = useState(PAGE);
  if (!items.length) return null;
  return (
    <Group header={`${title} · ${items.length}`}>
      {items.slice(0, shown).map((p) => (
        <PullRow
          key={p.id}
          p={p}
          name={name}
          agent={agent}
          onOpen={() => {
            onOpen(p);
          }}
        />
      ))}
      {items.length > shown && (
        <Row
          title={`Show ${Math.min(PAGE, items.length - shown)} more`}
          variant="action"
          render={press(() => {
            setShown((n) => n + PAGE);
          })}
        />
      )}
    </Group>
  );
}

const QA_WORD: Record<string, [string, Tone]> = {
  pass: ['QA passed', 'ok'],
  fail: ['QA found problems', 'bad'],
  partial: ['QA partly verified', 'warn'],
  skipped: ['QA skipped: nothing runnable changed', 'idle'],
};

function reviewLine(p: Pull): [string, Tone] {
  const r = p.review;
  const c = r?.counts;
  if (p.outcome === 'blocking') return [`Changes requested · ${plural(c?.blocking ?? 0, 'blocking finding')}`, 'bad'];
  if (p.outcome === 'findings') return [plural((c?.findings ?? 0) || (c?.open ?? 0), 'finding'), 'warn'];
  if (p.outcome === 'clean') return ['Approved · no findings', 'ok'];
  if (p.outcome === 'reviewing' && r?.status === 'paused' && r.signin)
    return ['Paused until you sign in again', 'warn'];
  if (p.outcome === 'reviewing' && r?.status === 'paused')
    return [`Paused for the usage limit · ${resumesLabel(r.resumes_at)}`, 'warn'];
  if (p.outcome === 'reviewing') return [r?.status === 'queued' ? 'Queued for review' : 'Being reviewed now', 'info'];
  if (p.outcome === 'failed') return ['The review failed', 'bad'];
  return [p.draft ? 'Draft · not reviewed yet' : 'Not reviewed yet', 'idle'];
}

/** A pull request's review in brief: the verdict, each finding with its place in the code, and QA. */
function ReviewSheet({ p, companion, onClose }: { p: Pull | null; companion: Companion; onClose: () => void }) {
  const stopTask = useStopTask(companion);
  const d: ReviewDetail | undefined = p?.review?.detail;
  const running = p?.outcome === 'reviewing' && p.review?.status !== 'queued' && !!p.review?.task;
  const [line, tone] = p ? reviewLine(p) : ['', 'idle' as Tone];
  const reviewed = p?.review?.at ? Date.parse(p.review.at) / 1000 : 0;
  const qa = d?.qa.verdict ? (QA_WORD[d.qa.verdict] ?? [`QA: ${d.qa.verdict}`, 'idle']) : null;
  return (
    <PageSheet
      open={!!p}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={p ? `#${p.number} ${p.title}` : ''}
    >
      {p && (
        <Stack>
          <Group
            footer={`${p.author} · ${p.repo} · +${thousands(p.additions)} −${thousands(p.deletions)} · updated ${ago(Date.parse(p.updated) / 1000)}`}
          >
            <Row
              icon={
                <GlyphTile
                  icon={tone === 'ok' ? 'check' : tone === 'bad' ? 'alert' : 'clock'}
                  tone={tone === 'idle' ? undefined : tone === 'accent' ? undefined : tone}
                />
              }
              title={line}
              detail={
                p.review?.status === 'done' && reviewed > 0
                  ? `reviewed ${ago(reviewed)}${outdated(p) ? ' · new commits since' : ''}`
                  : undefined
              }
            />
            {p.review?.plan && (
              <Row
                icon={<GlyphTile icon="info" />}
                title={planLine(p.review.plan)}
                detail={
                  <Text variant="footnote" tone="muted">
                    {sizeLine(p.review.plan)} · {p.review.plan.models}
                  </Text>
                }
                wrap
              />
            )}
          </Group>
          {d && d.findings.length > 0 && (
            <Group header={plural(d.findings.length, 'finding')}>
              {d.findings.map((f, i) => (
                <Row
                  key={`${f.path}:${f.line ?? 0}:${i}`}
                  icon={
                    <GlyphTile
                      icon={f.severity === 'blocking' ? 'alert' : 'info'}
                      tone={f.severity === 'blocking' ? 'bad' : 'warn'}
                    />
                  }
                  title={f.title}
                  wrap
                  detail={
                    <Stack gap="tight">
                      {f.path && (
                        <Text
                          variant="footnote"
                          tone="muted"
                        >{`${f.severity === 'blocking' ? 'Blocking' : 'Non-blocking'} · ${f.path}${f.line ? `:${f.start_line ? `${f.start_line}-` : ''}${f.line}` : ''}`}</Text>
                      )}
                      {f.excerpt && <Console label="The lines it is about">{f.excerpt}</Console>}
                      {f.body && <Text variant="footnote">{f.body}</Text>}
                    </Stack>
                  }
                  render={f.link ? link(f.link) : undefined}
                />
              ))}
            </Group>
          )}
          {qa && (
            <Group header="QA">
              <Row
                icon={<GlyphTile icon="check" tone={qa[1] === 'idle' || qa[1] === 'accent' ? undefined : qa[1]} />}
                title={qa[0]}
                detail={d?.qa.text || undefined}
                wrap
              />
            </Group>
          )}
          {!d && p.review?.status === 'done' && (
            <Group footer="The full review is on GitHub.">
              <Row title={p.review.outcome ? <Markdown text={p.review.outcome} inline /> : 'Reviewed.'} wrap />
            </Group>
          )}
          {running && companion.mine && (
            <Group>
              <Row
                icon={<GlyphTile icon="close" tone="bad" />}
                title={stopLabel('review')}
                variant="action"
                render={press(() => {
                  void stopTask(p.review?.task ?? '', 'review');
                })}
              />
            </Group>
          )}
          <Group>
            {(d?.review_url ?? p.review?.url) && (
              <Row
                icon={<GlyphTile icon="globe" />}
                title="Open the review on GitHub"
                chevron
                render={link(d?.review_url ?? p.review?.url ?? p.url)}
              />
            )}
            {d?.qa.url && (
              <Row icon={<GlyphTile icon="globe" />} title="Open the QA report" chevron render={link(d.qa.url)} />
            )}
            <Row icon={<GlyphTile icon="branch" />} title="Open the pull request" chevron render={link(p.url)} />
          </Group>
        </Stack>
      )}
    </PageSheet>
  );
}

/** Its open pull requests, with each review's state; `?pr=` opens one's review and `?filter=` picks an outcome. */
export function PullRequests({ d }: { d: Companion }) {
  const pulls = d.pulls;
  const name = d.name;
  const agent = d.mine ? d.profile : '';
  const [refreshing, refresh] = usePullsRefresh(name, pulls?.github.at ?? 0);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<PullSort>('updated');
  const [params, setParams] = useSearchParams();
  const back = { label: d.display, to: `/companions/${name}` };
  const set = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    // the review sheet takes its own history entry while it is up (shell/history), so back closes it
    setParams(next, { replace: true, preventScrollReset: true });
  };
  if (!pulls)
    return (
      <Screen title="Pull requests" back={back}>
        <EmptyState icon={<Icon name="branch" />} title="No pull request reviews">
          {d.display} doesn&apos;t review pull requests.
        </EmptyState>
      </Screen>
    );
  const { github } = pulls;
  const asked = params.get('filter');
  const filter: PullFilter = FILTERS.some((f) => f.value === asked) ? (asked as PullFilter) : 'all';
  const open = pulls.items.find((p) => String(p.number) === params.get('pr') && p.id) ?? null;
  const actions = <BarButton icon="restart" label={refreshing ? 'Refreshing' : 'Refresh'} onClick={refresh} />;
  if (!github.ready && github.error === 'not set up')
    return (
      <Screen title="Pull requests" back={back}>
        <EmptyState icon={<Icon name="branch" />} title="Connect a GitHub App">
          Add its App ID and private key under Settings › Connection. Every repository the App is installed on shows up
          here.
        </EmptyState>
      </Screen>
    );
  const shown = arrange(pulls.items, query, sort, filter);
  const filters = FILTERS.map((f) => ({ ...f, count: arrange(pulls.items, query, sort, f.value).length }))
    .filter((f) => f.value === 'all' || f.value === filter || f.count > 0)
    .map((f) => ({ value: f.value, label: `${f.label} · ${f.count}` }));
  const { mine, others } = grouped(shown, pulls.me);
  const where = github.accounts.length ? ` in ${github.accounts.join(', ')}` : '';
  return (
    <Screen
      title="Pull requests"
      back={back}
      actions={actions}
      status={
        <span>
          {github.error
            ? `GitHub didn't answer: ${github.error}`
            : `${plural(pulls.items.length, 'open pull request')}${where}${github.at ? ` · checked ${ago(github.at)}` : ''}`}
        </span>
      }
    >
      <Batch items={pulls.items} />
      <Stack gap="section">
        <SearchField
          aria-label="Search pull requests"
          placeholder="Search, or label:bug"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
          }}
        />
        <Inline gap="sm" wrap>
          <ChipMenu
            label="Show"
            value={filter}
            options={filters}
            onChange={(v) => {
              set('filter', v === 'all' ? null : v);
            }}
          />
          <ChipMenu label="Sort" icon="filter" value={sort} options={SORTS} onChange={setSort} />
        </Inline>
      </Stack>
      {shown.length ? (
        <>
          <PullGroup
            title="Authored"
            items={mine}
            name={name}
            agent={agent}
            onOpen={(p) => {
              set('pr', String(p.number));
            }}
          />
          <PullGroup
            title="Others"
            items={others}
            name={name}
            agent={agent}
            onOpen={(p) => {
              set('pr', String(p.number));
            }}
          />
        </>
      ) : (
        <EmptyState
          icon={<Icon name="branch" />}
          title={pulls.items.length ? 'Nothing matches' : refreshing ? 'Looking…' : 'No open pull requests'}
        >
          {pulls.items.length
            ? 'Try other words or another filter.'
            : 'New pull requests in the repositories the App can see show up here.'}
        </EmptyState>
      )}
      <ReviewSheet
        p={open}
        companion={d}
        onClose={() => {
          set('pr', null);
        }}
      />
    </Screen>
  );
}
