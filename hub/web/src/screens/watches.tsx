import { useState } from 'react';
import { useWatches } from '../api/queries';
import type { Watch, WatchHit, WatchMonitor } from '../api/types';
import { capitalize, plural, upcoming } from '../lib/format';
import { FIX_STATE, hitCounts, MONITOR_STATE, NEED, WATCH_STATE, watchLine, watchOver } from '../lib/watch';
import {
  BodyField,
  ChipMenu,
  EmptyState,
  FormSheet,
  GlyphTile,
  Group,
  Icon,
  link,
  page,
  press,
  Row,
  RowMenu,
  SkeletonRows,
  Sparkline,
  Status,
  TextField,
} from '../ds';
import { useAct } from './act';

// The agent's PR watches, its owner's: a card per running watch (its state, what it needs, its fix, its monitors'
// ticks), then the finished ones. Everything shown is the watch's machines and jobs as the agent serves them.

const HOURS = [
  { value: '2', label: '2 hours' },
  { value: '4', label: '4 hours' },
  { value: '6', label: '6 hours' },
];

export function Watches({ agent }: { agent: string }) {
  const read = useWatches(agent);
  const [adding, setAdding] = useState(false);
  const [answering, setAnswering] = useState<Watch | null>(null);
  const watches = read.data?.watches;
  const add = (
    <Group footer="Or tag your companion: watch and the PR’s link.">
      <Row
        icon={<GlyphTile icon="plus" />}
        title="Watch a PR…"
        variant="action"
        render={press(() => {
          setAdding(true);
        })}
      />
    </Group>
  );
  const sheets = (
    <>
      <StartSheet agent={agent} open={adding} onOpenChange={setAdding} />
      <AnswerSheet
        agent={agent}
        watch={answering}
        onClose={() => {
          setAnswering(null);
        }}
      />
    </>
  );
  if (!watches)
    return read.isError ? (
      <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read its watches">
        {read.error.message}
      </EmptyState>
    ) : (
      <SkeletonRows count={5} />
    );
  const live = watches.filter((w) => !watchOver(w));
  const over = watches.filter(watchOver);
  if (!watches.length)
    return (
      <>
        <EmptyState icon={<Icon name="eye" />} title="No PR watches yet">
          A watched PR is checked for a few hours after it reaches production. You hear only if something looks wrong.
        </EmptyState>
        {add}
        {sheets}
      </>
    );
  return (
    <>
      {add}
      {live.map((w) => (
        <WatchCard
          key={w.id}
          agent={agent}
          w={w}
          onAnswer={() => {
            setAnswering(w);
          }}
        />
      ))}
      {over.length > 0 && (
        <Group header="Finished">
          {over.map((w) => (
            <Row
              key={w.id}
              icon={<GlyphTile icon={WATCH_STATE[w.state].icon} tone={w.state === 'done' ? 'ok' : undefined} />}
              title={w.title}
              detail={`#${w.number} · ${watchLine(w)}`}
              chevron
              render={link(w.url)}
            />
          ))}
        </Group>
      )}
      {sheets}
    </>
  );
}

function WatchCard({ agent, w, onAnswer }: { agent: string; w: Watch; onAnswer: () => void }) {
  const act = useAct();
  const pill = WATCH_STATE[w.state];
  const url = `/api/agents/${agent}/watches/act`;
  const run = (body: Record<string, unknown>, how: Parameters<typeof act>[2] = {}) => act(url, { id: w.id, ...body }, how);
  const hit = w.hits[0];
  const footer = [
    w.by && capitalize(w.by.replace(/^the owner/, 'started by you')),
    w.budget.wakes ? `${w.budget.wakes} of ${w.budget.maxWakes} looks` : '',
    w.next.tick ? `next check ${upcoming(w.next.tick)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <Group header={`${w.repo} #${w.number}`} footer={footer || undefined}>
      <Row
        icon={<GlyphTile icon={pill.icon} tone={pill.tone === 'idle' ? undefined : pill.tone} />}
        title={w.title}
        detail={
          <>
            <Status tone={pill.tone} live={pill.live} toned={w.state === 'needs_you'}>
              {pill.label}
            </Status>
            {/* a hit has rows of its own below (what rose, the fix): the line would only repeat them */}
            {!hit && ` · ${watchLine(w)}`}
          </>
        }
        accessory={
          <RowMenu
            label={`#${w.number}: actions`}
            actions={[
              { label: 'Open the PR', icon: 'external', onSelect: () => window.open(w.url, '_blank', 'noopener') },
              ...(w.link ? [{ label: 'Open its chat', icon: 'chat', onSelect: () => window.open(w.link, '_self') }] : []),
              ...(w.state === 'watching' || w.state === 'waiting_release' || w.state === 'armed'
                ? [{ label: 'Check now', icon: 'restart', onSelect: () => void run({ action: 'check' }) }]
                : []),
              ...(w.state === 'watching'
                ? [{ label: 'Watch 1 hour longer', icon: 'clock', onSelect: () => void run({ action: 'extend', hours: 1 }) }]
                : []),
              {
                label: 'Stop watching',
                icon: 'close',
                danger: true,
                onSelect: () =>
                  void run(
                    { action: 'stop' },
                    {
                      confirm: {
                        title: `Stop watching #${w.number}?`,
                        text: 'Its monitors stop. A fix already opened stays open.',
                        confirm: 'Stop',
                        danger: true,
                      },
                    },
                  ),
              },
            ]}
          />
        }
      />
      {w.need && <NeedRows agent={agent} w={w} onAnswer={onAnswer} run={run} />}
      {hit && <HitRows hit={hit} run={run} />}
      {w.monitors.map((m) => (
        <MonitorRow key={m.id} m={m} />
      ))}
    </Group>
  );
}

type Run = (
  body: Record<string, unknown>,
  how?: { confirm?: { title: string; text?: string; confirm: string } },
) => Promise<boolean>;

function NeedRows({ agent, w, onAnswer, run }: { agent: string; w: Watch; onAnswer: () => void; run: Run }) {
  const need = w.need;
  if (!need) return null;
  const words = NEED[need.kind];
  const accounts = page(`/agents/${agent}/accounts`);
  if (need.kind === 'signin' || need.kind === 'connect')
    return (
      <Row
        icon={<GlyphTile icon="key" tone="warn" />}
        title={words.action}
        detail={need.detail}
        variant="action"
        render={accounts}
      />
    );
  if (need.kind === 'confirm_setup')
    return (
      <Row
        icon={<GlyphTile icon="check" tone="accent" />}
        title={words.action}
        detail={`Releases show as ${w.proposal}`}
        variant="action"
        render={press(() => void run({ action: 'confirm' }))}
      />
    );
  if (need.kind === 'no_signal')
    return (
      <>
        <Row
          icon={<GlyphTile icon="link" tone="accent" />}
          title="Connect a log or error tool…"
          variant="action"
          render={accounts}
        />
        <Row
          icon={<GlyphTile icon="chat" />}
          title={words.action}
          detail="In your words: a dashboard, a command"
          variant="action"
          render={press(onAnswer)}
        />
      </>
    );
  return (
    <Row
      icon={<GlyphTile icon="restart" tone="warn" />}
      title={words.action}
      detail={need.detail}
      variant="action"
      render={press(() => void run({ action: 'retry' }))}
    />
  );
}

function HitRows({ hit, run }: { hit: WatchHit; run: Run }) {
  const fix = hit.fix;
  const fixPill = fix ? FIX_STATE[fix.state] : null;
  const review =
    fix?.review === 'approve'
      ? 'approved'
      : fix?.review === 'changes'
        ? 'changes asked'
        : fix?.review === 'none'
          ? 'not reviewed'
          : '';
  return (
    <>
      <Row
        icon={<GlyphTile icon="alert" tone={hit.severe ? 'bad' : 'warn'} />}
        title={hit.title}
        detail={hitCounts(hit)}
        chevron={!!hit.link}
        render={hit.link ? link(hit.link) : undefined}
      />
      {fix && fixPill && (
        <Row
          icon={<GlyphTile icon={fixPill.icon} tone={fixPill.tone === 'idle' ? undefined : fixPill.tone} />}
          title={fix.pr ? `Fix: #${fix.pr.number}` : fixPill.label}
          detail={
            <>
              <Status tone={fixPill.tone} live={fixPill.live}>
                {fixPill.label}
              </Status>
              {[review, fix.why || fix.summary].filter(Boolean).map((s) => ` · ${s}`)}
            </>
          }
          chevron={!!fix.pr}
          render={fix.pr ? link(fix.pr.url) : undefined}
        />
      )}
      {fix?.state === 'waiting_owner' && (
        <>
          <Row
            icon={<GlyphTile icon="check" tone="accent" />}
            title="Merge the fix"
            detail="Squash-merged as you"
            variant="action"
            render={press(
              () =>
                void run(
                  { action: 'merge', hit: hit.id },
                  { confirm: { title: `Merge #${fix.pr?.number ?? ''}?`, text: 'It’s squash-merged as you.', confirm: 'Merge' } },
                ),
            )}
          />
          <Row
            icon={<GlyphTile icon="close" />}
            title="Leave it unmerged"
            variant="action"
            render={press(() => void run({ action: 'decline', hit: hit.id }))}
          />
        </>
      )}
    </>
  );
}

function MonitorRow({ m }: { m: WatchMonitor }) {
  const pill = MONITOR_STATE[m.state];
  const last = m.points.at(-1);
  const usual = last ? ` · usually ${Math.round(last.usual)}` : '';
  return (
    <Row
      title={m.title}
      detail={[
        `${pill.label}${m.state === 'quiet' || m.state === 'firing' ? usual : ''}`,
        m.server,
        m.note,
        m.maybeNotThisPr && 'whole service',
      ]
        .filter(Boolean)
        .join(' · ')}
      trailing={
        m.points.length > 0 ? (
          <Sparkline
            points={m.points}
            label={`${m.title}: ${plural(m.points.length, 'check')}, latest ${Math.round(last?.value ?? 0)}${usual.replace(' · ', ', ')}`}
          />
        ) : undefined
      }
    />
  );
}

function StartSheet({ agent, open, onOpenChange }: { agent: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const act = useAct();
  const [pr, setPr] = useState('');
  const [hours, setHours] = useState('4');
  const [busy, setBusy] = useState(false);
  const given = pr.trim();
  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Watch a PR"
      submit="Watch"
      busy={busy}
      canSubmit={/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|^[\w.-]+\/[\w.-]+#\d+$/.test(given)}
      onSubmit={() => {
        setBusy(true);
        void act(`/api/agents/${agent}/watches/start`, { pr: given, hours: Number(hours) })
          .then((ok) => {
            if (ok) {
              setPr('');
              onOpenChange(false);
            }
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <Group footer="Checked from when it reaches production. You hear only if something looks wrong.">
        <Row
          title="PR"
          trailing={
            <TextField
              aria-label="Pull request"
              placeholder="Link or owner/repo#123"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={pr}
              onChange={(e) => {
                setPr(e.target.value);
              }}
            />
          }
        />
        <Row title="For" trailing={<ChipMenu label="For" value={hours} options={HOURS} onChange={setHours} />} />
      </Group>
    </FormSheet>
  );
}

function AnswerSheet({ agent, watch, onClose }: { agent: string; watch: Watch | null; onClose: () => void }) {
  const act = useAct();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <FormSheet
      open={watch !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="How do you check it?"
      submit="Send"
      busy={busy}
      canSubmit={!!text.trim()}
      onSubmit={() => {
        if (!watch) return;
        setBusy(true);
        void act(`/api/agents/${agent}/watches/act`, { id: watch.id, action: 'answer', text: text.trim() })
          .then((ok) => {
            if (ok) {
              setText('');
              onClose();
            }
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <BodyField
        aria-label="How you check production"
        placeholder="The Grafana board “API errors”, or kubectl logs on the api pods"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
    </FormSheet>
  );
}
