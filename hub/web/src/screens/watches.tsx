import { useState } from 'react';
import { usePost } from '../api/actions';
import { useWatches } from '../api/queries';
import type { Watch, WatchClaim, WatchHit, WatchMonitor } from '../api/types';
import { useFeedback } from '../lib/feedback';
import { capitalize, plural, upcoming } from '../lib/format';
import {
  CLAIM_STATE,
  claimLine,
  FIX_STATE,
  hitCounts,
  monitorLine,
  NEED,
  stagesOf,
  watchLine,
  watchOver,
  watchPill,
} from '../lib/watch';
import {
  BodyField,
  ChipMenu,
  CodeText,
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
  sayError,
  SkeletonRows,
  Sparkline,
  StageTrack,
  Status,
  TextField,
  Wraps,
} from '../ds';
import { useAct } from './act';

// The agent's PR watches, its owner's: a card per running watch, titled by its PR (its way to production as a track,
// what it needs, each claim checked before → after, what broke and its fix, the checks for anything new), then the
// finished ones with their verdict. Everything shown is the watch's machines and jobs as the agent serves them.

const HOURS = [
  { value: '2', label: '2 hours' },
  { value: '4', label: '4 hours' },
  { value: '6', label: '6 hours' },
];

const undoBy = () => Date.now() + 6000; // the agent holds a merge this long

type Answering = { watch: Watch; why: 'how' | 'change' } | null;

export function Watches({ agent }: { agent: string }) {
  const read = useWatches(agent);
  const [adding, setAdding] = useState(false);
  const [answering, setAnswering] = useState<Answering>(null);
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
        answering={answering}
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
          A watched PR is followed to production, then checked there: did it do what it said, and did it break anything new.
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
          onAnswer={(why) => {
            setAnswering({ watch: w, why });
          }}
        />
      ))}
      {over.length > 0 && (
        <Group header="Finished">
          {over.map((w) => {
            const pill = watchPill(w);
            return (
              <Row
                key={w.id}
                icon={<GlyphTile icon={pill.icon} tone={pill.tone === 'idle' ? undefined : pill.tone} />}
                title={`#${w.number} ${w.title}`}
                wrap
                detail={
                  <Wraps>
                    <Status tone={pill.tone}>{pill.label}</Status>
                    {` · ${w.repo} · ${watchLine(w)}`}
                  </Wraps>
                }
                chevron
                render={link(w.url)}
              />
            );
          })}
        </Group>
      )}
      {sheets}
    </>
  );
}

type Run = (
  body: Record<string, unknown>,
  how?: { confirm?: { title: string; text?: string; confirm: string; danger?: boolean } },
) => Promise<boolean>;

function WatchCard({ agent, w, onAnswer }: { agent: string; w: Watch; onAnswer: (why: 'how' | 'change') => void }) {
  const act = useAct();
  const pill = watchPill(w);
  const run: Run = (body, how = {}) => act(`/api/agents/${agent}/watches/act`, { id: w.id, ...body }, how);
  const broke = w.hits.filter((h) => !h.claim);
  const footer = [
    w.by && capitalize(w.by.replace(/^the owner/, 'started by you')),
    w.budget.wakes ? `${w.budget.wakes} of ${w.budget.maxWakes} looks` : '',
    w.next.tick ? `next check ${upcoming(w.next.tick)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const checks = w.monitors.filter((m) => !m.claim);
  return (
    <Group header={w.repo} footer={footer || undefined}>
      <Row
        icon={<GlyphTile icon={pill.icon} tone={pill.tone === 'idle' ? undefined : pill.tone} />}
        title={`#${w.number} ${w.title}`}
        wrap
        detail={
          <Wraps>
            <Status tone={pill.tone} live={pill.live} toned={w.state === 'needs_you'}>
              {pill.label}
            </Status>
            {/* what broke has rows of its own below: the line would only repeat them */}
            {!(w.state === 'hit' && broke.length) && ` · ${watchLine(w)}`}
          </Wraps>
        }
        accessory={<CardMenu w={w} run={run} />}
      />
      <StageTrack stages={stagesOf(w)} label={`#${w.number} on its way to production`} />
      {w.need && <NeedRows agent={agent} w={w} onAnswer={onAnswer} run={run} />}
      {w.claims.map((c) => (
        <ClaimRows key={c.id} agent={agent} w={w} c={c} run={run} />
      ))}
      {broke.map((h) => (
        <HitRows key={h.id} agent={agent} w={w} hit={h} run={run} />
      ))}
      {checks.map((m) => (
        <MonitorRow key={m.id} m={m} />
      ))}
    </Group>
  );
}

function CardMenu({ w, run }: { w: Watch; run: Run }) {
  return (
    <RowMenu
      label={`#${w.number}: actions`}
      actions={[
        { label: 'Open the PR', icon: 'external', onSelect: () => window.open(w.url, '_blank', 'noopener') },
        ...(w.link ? [{ label: 'Open its chat', icon: 'chat', onSelect: () => window.open(w.link, '_self') }] : []),
        ...(w.state === 'watching' || w.state === 'waiting_release' || w.state === 'armed'
          ? [{ label: 'Check now', icon: 'restart', onSelect: () => void run({ action: 'check' }) }]
          : []),
        ...(w.state === 'watching'
          ? [{ label: 'Check 1 hour longer', icon: 'clock', onSelect: () => void run({ action: 'extend', hours: 1 }) }]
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
                  text: 'Its checks stop. A fix already opened stays open.',
                  confirm: 'Stop',
                  danger: true,
                },
              },
            ),
        },
      ]}
    />
  );
}

function NeedRows({ agent, w, onAnswer, run }: { agent: string; w: Watch; onAnswer: (why: 'how' | 'change') => void; run: Run }) {
  const need = w.need;
  if (!need) return null;
  const words = NEED[need.kind];
  const accounts = page(`/agents/${agent}/accounts`);
  if (need.kind === 'signin' || need.kind === 'connect')
    return <Row icon={<GlyphTile icon="key" tone="warn" />} title={words.action} variant="action" render={accounts} />;
  if (need.kind === 'confirm')
    return (
      <>
        {w.asks.map((a) => (
          <Row
            key={`${a.server}/${a.tool}/${a.args}`}
            icon={<GlyphTile icon="alert" tone="warn" />}
            title={`${a.server}/${a.tool}`}
            detail={<CodeText text={a.args} />}
            wrap
          />
        ))}
        <Row
          icon={<GlyphTile icon="check" tone="accent" />}
          title={w.asks.length > 1 ? 'Allow these calls' : 'Allow this call'}
          detail="Only as shown above"
          variant="action"
          render={press(() => void run({ action: 'confirm', seen: w.seen }))}
        />
        <Row
          icon={<GlyphTile icon="edit" />}
          title="Change…"
          detail="Say what to check instead"
          variant="action"
          render={press(() => {
            onAnswer('change');
          })}
        />
      </>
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
          render={press(() => {
            onAnswer('how');
          })}
        />
      </>
    );
  return (
    <Row
      icon={<GlyphTile icon="restart" tone="warn" />}
      title={words.action}
      variant="action"
      render={press(() => void run({ action: 'retry' }))}
    />
  );
}

// A claim: what the PR says it does, its state and before → after, its measure's ticks, then what the model found
// and the fix when it failed.
function ClaimRows({ agent, w, c, run }: { agent: string; w: Watch; c: WatchClaim; run: Run }) {
  const pill = CLAIM_STATE[c.state];
  const line = claimLine(c);
  const measured = w.monitors.find((m) => m.claim === c.id && m.points.length > 0);
  const hit = w.hits.find((h) => h.claim === c.id);
  const spark = (at: 'below' | 'trailing') =>
    measured ? (
      <Sparkline
        at={at}
        points={measured.points}
        label={`${c.text}: ${line}, over the last ${plural(measured.points.length, 'check')}`}
      />
    ) : undefined;
  return (
    <>
      <Row
        icon={<GlyphTile icon={pill.icon} tone={pill.tone === 'idle' ? undefined : pill.tone} />}
        title={capitalize(c.text)}
        wrap
        detail={
          <>
            <Wraps>
              <Status tone={pill.tone} live={pill.live}>
                {pill.label}
              </Status>
              {` · ${line}`}
            </Wraps>
            {spark('below')}
          </>
        }
        trailing={spark('trailing')}
        chevron={!!c.link}
        render={c.link ? link(c.link) : undefined}
      />
      {c.report && <Row icon={<GlyphTile icon="sparkle" />} title="What I found" wrap detail={<Wraps>{c.report}</Wraps>} />}
      {hit?.fix && <FixRows agent={agent} w={w} hit={hit} run={run} />}
    </>
  );
}

// Something new that broke: what, against before the release, and its fix.
function HitRows({ agent, w, hit, run }: { agent: string; w: Watch; hit: WatchHit; run: Run }) {
  return (
    <>
      <Row
        icon={<GlyphTile icon="alert" tone={hit.severe ? 'bad' : 'warn'} />}
        title={hit.title}
        wrap
        detail={<Wraps>{`${hit.isNew ? 'New since release' : 'Above the usual'} · ${hitCounts(hit)}`}</Wraps>}
        chevron={!!hit.link}
        render={hit.link ? link(hit.link) : undefined}
      />
      {hit.fix && <FixRows agent={agent} w={w} hit={hit} run={run} />}
    </>
  );
}

const REVIEW = { approve: 'approved', changes: 'changes asked', none: 'not reviewed', '': '' } as const;

function FixRows({ agent, w, hit, run }: { agent: string; w: Watch; hit: WatchHit; run: Run }) {
  const post = usePost();
  const { undoable } = useFeedback();
  const fix = hit.fix;
  if (!fix) return null;
  const pill = FIX_STATE[fix.state];
  const url = `/api/agents/${agent}/watches/act`;
  // merged after 6 s unless taken back, as Docket's merge is
  const merge = async () => {
    try {
      await post(url, { id: w.id, action: 'merge', hit: hit.id, seen: fix.sha });
    } catch (e) {
      sayError(e);
      return;
    }
    undoable(`Merging #${fix.pr?.number ?? ''}`, undoBy(), async () => {
      const said = await post(url, { id: w.id, action: 'undo', hit: hit.id, seen: fix.sha });
      return said || 'Undone: nothing was merged.';
    });
  };
  return (
    <>
      <Row
        icon={<GlyphTile icon={pill.icon} tone={pill.tone === 'idle' ? undefined : pill.tone} />}
        title={fix.pr ? `Fix: #${fix.pr.number}` : pill.label}
        wrap
        detail={
          <Wraps>
            <Status tone={pill.tone} live={pill.live}>
              {pill.label}
            </Status>
            {[REVIEW[fix.review], fix.why || fix.summary].filter(Boolean).map((s) => ` · ${s}`)}
          </Wraps>
        }
        chevron={!!fix.pr}
        render={fix.pr ? link(fix.pr.url) : undefined}
      />
      {fix.state === 'waiting_owner' && (
        <>
          <Row
            icon={<GlyphTile icon="check" tone="accent" />}
            title="Merge the fix"
            detail="Squash-merged as you, the commit that was reviewed"
            variant="action"
            render={press(() => void merge())}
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
  const line = monitorLine(m);
  const spark = (at: 'below' | 'trailing') =>
    m.points.length > 0 ? (
      <Sparkline at={at} points={m.points} label={`${m.title}: ${line}, over the last ${plural(m.points.length, 'check')}`} />
    ) : undefined;
  return (
    <Row
      title={m.title}
      wrap
      detail={
        <>
          <Wraps>{line}</Wraps>
          {spark('below')}
        </>
      }
      trailing={spark('trailing')}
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
      <Group footer="Followed to production, then checked there: does it do what it says, and is anything new broken.">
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
        <Row title="Check for" trailing={<ChipMenu label="Check for" value={hours} options={HOURS} onChange={setHours} />} />
      </Group>
    </FormSheet>
  );
}

const ASK = {
  how: {
    title: 'How do you check it?',
    label: 'How you check production',
    placeholder: 'The Grafana board “API errors”, or kubectl logs on the api pods',
  },
  change: {
    title: 'What should it check?',
    label: 'What to check instead',
    placeholder: 'Check the p95 of /board, not the whole API',
  },
};

function AnswerSheet({ agent, answering, onClose }: { agent: string; answering: Answering; onClose: () => void }) {
  const act = useAct();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const ask = ASK[answering?.why ?? 'how'];
  return (
    <FormSheet
      open={answering !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={ask.title}
      submit="Send"
      busy={busy}
      canSubmit={!!text.trim()}
      onSubmit={() => {
        if (!answering) return;
        setBusy(true);
        void act(`/api/agents/${agent}/watches/act`, { id: answering.watch.id, action: 'answer', text: text.trim() })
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
        aria-label={ask.label}
        placeholder={ask.placeholder}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
    </FormSheet>
  );
}
