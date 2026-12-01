import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useCompanionCases } from '../../api/queries';
import type { Case, CaseCounts, CaseItem, ItemState, Task } from '../../api/types';
import {
  type CaseFilter,
  fraction,
  ITEM_PILL,
  itemHistory,
  ledgerEvents,
  ledgerLines,
  lineOf,
  PHASE_PILL,
  routeLine,
  waitingOnYou,
} from '../../lib/companion';
import { plural } from '../../lib/format';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button, LinkButton } from '../../ui/Button';
import { FoldRow, Segments } from '../../ui/controls';
import { Expandable } from '../../ui/Expandable';
import { Icon } from '../../ui/Icon';
import { Inline } from '../../ui/layout';
import { Empty, Loading, Section } from '../../ui/page';
import { Badge, Pill } from '../../ui/status';
import { When } from '../../ui/When';
import { useChatApp } from './chatApp';
import { CaseSummary, Conversation, privateTalk, theirs } from './Conversation';
import { Avatar } from './parts';
import { Markdown } from '../../ui/Markdown';

const PAGE = 25; // cases shown at first, and per "Show more"

const styles = stylex.create({
  list: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: space.md },
  summary: { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', gap: space.lg },
  who: { display: 'grid', gap: space.xxxs, minWidth: 0 },
  // what the case is about, one line; who and where under it
  title: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  ask: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    color: colors.muted,
    fontSize: text.md,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  side: { display: 'grid', justifyItems: 'end', gap: space.xxs, color: colors.faint, fontSize: text.sm },
  pills: { display: 'flex', gap: space.xs, flexWrap: 'wrap', justifyContent: 'flex-end' },
  body: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: space.lg, minWidth: 0 },
  // what waits on the owner, on top: decided in its chat app, where the cards are
  waiting: {
    display: 'grid',
    gap: space.sm,
    padding: space.lg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    backgroundColor: colors.sunk,
  },
  waitingHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: space.md, flexWrap: 'wrap' },
  waitingTitle: { fontWeight: 600, display: 'flex', alignItems: 'center', gap: space.sm },
  waitingList: { margin: 0, paddingInlineStart: space.xl, display: 'grid', gap: space.xxs, fontSize: text.md },
  msg: {
    display: 'grid',
    gap: space.xxs,
    maxWidth: { default: '78%', [media.phone]: '100%' },
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
  },
  theirs: { justifySelf: 'start' },
  ours: { justifySelf: 'end', backgroundColor: colors.raised },
  // between the owner and the companion: never seen by the colleague
  private: { justifySelf: 'end', backgroundColor: colors.sunk, borderStyle: 'dashed', borderColor: colors.line2 },
  head: { display: 'flex', alignItems: 'center', gap: space.sm, flexWrap: 'wrap', fontSize: text.sm, color: colors.muted },
  from: { fontWeight: 600, color: colors.fg },
  text: { overflowWrap: 'anywhere', fontSize: text.md },
  note: { fontSize: text.sm, color: colors.muted, overflowWrap: 'anywhere' },
  // a decision or a change (approval, login, edit, poll change): a line across, its state on the right
  event: {
    minWidth: 0,
    paddingBlock: space.sm,
    paddingInline: space.md,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    fontSize: text.md,
  },
  // icon, what it is (wrapping, never clipped), its state and time; the state wraps under on a narrow screen
  eventHead: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: space.sm, minWidth: 0, flexGrow: 1 },
  eventTitle: { flexGrow: 1, flexBasis: '12rem', minWidth: 0, overflowWrap: 'anywhere', textAlign: 'start' },
  eventIcon: { color: colors.muted, display: 'inline-flex' },
  eventMore: { display: 'grid', gap: space.xs, minWidth: 0, overflowWrap: 'anywhere', paddingInlineStart: space.xl },
  // the decision: tinted in its tone so it reads at a glance
  decidedok: { backgroundColor: colors.okSoft, borderColor: 'transparent', fontWeight: 600 },
  decidedbad: { backgroundColor: colors.badSoft, borderColor: 'transparent', fontWeight: 600 },
  decidedwarn: { backgroundColor: colors.warnSoft, borderColor: 'transparent', fontWeight: 600 },
  decidedidle: { backgroundColor: colors.raised, borderColor: 'transparent', fontWeight: 600 },
  decidedinfo: { backgroundColor: colors.raised, borderColor: 'transparent', fontWeight: 600 },
  tag: {
    fontFamily: font.mono,
    fontSize: text.xxs,
    paddingInline: space.xs,
    borderRadius: radius.xs,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    color: colors.muted,
  },
  foot: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: space.sm, flexWrap: 'wrap' },
  route: { display: 'flex', alignItems: 'center', gap: space.xs, color: colors.faint, fontSize: text.sm, minWidth: 0 },
  links: { display: 'flex', justifyContent: 'flex-end', gap: space.sm, flexWrap: 'wrap', marginInlineStart: 'auto' },
});

const lastAt = (t: Task) => t.items.at(-1)?.at ?? t.startedAt;

const firstAsk = (t: Task) => t.items.find((i) => i.kind === 'in' && !i.private)?.text ?? t.title;

/** The item's state, with how it got there on hover; nothing for a message that simply went out. `asked`: the row for
 * the moment it was asked, before it was decided (the decision has its own row, at its own time). */
function State({ it, asked }: { it: CaseItem; asked?: boolean }) {
  if ((it.kind === 'message' || it.kind === 'final') && it.state === 'sent') return null;
  if (it.kind === 'in') return null;
  const [label, tone] = asked ? (['Asked you', 'idle'] as const) : ITEM_PILL[it.state];
  return (
    <span title={itemHistory(it)}>
      <Pill tone={tone} dot={!asked && it.state === 'awaiting_owner'}>
        {label}
      </Pill>
    </span>
  );
}

// states that are an answer to what was asked (an approval's yes or no, a send that went out or was refused...)
const DECIDED: ItemState[] = ['approved', 'rejected', 'sent', 'applied', 'refused', 'replaced', 'withdrawn', 'failed', 'lost'];

/** When the item was decided, if it was after it was asked: the time of its last state change. */
export function decidedAt(it: CaseItem): number | null {
  const last = it.history.at(-1);
  return last && DECIDED.includes(it.state) && last[1] > it.at + 1 ? last[1] : null;
}

// how a decision reads in the timeline, by the state it ended in
const VERDICT: Partial<Record<ItemState, string>> = { approved: 'You approved', rejected: 'You declined' };

/** The decision itself, at the time it was made, tinted in its tone: "You approved: Deploy Client Pulse…". */
function Decided({ it }: { it: CaseItem }) {
  const d = DECISION[it.kind] ?? { icon: 'check', what: () => it.text || '' };
  const [label, tone] = ITEM_PILL[it.state];
  const what = d.what(it).replace(/^Approval: /, '');
  const verdict = VERDICT[it.state] ?? label;
  return (
    <div {...stylex.props(styles.event, styles[`decided${tone}`])} aria-label={`Decision: ${what}`}>
      <span {...stylex.props(styles.eventHead)}>
        <Icon name={tone === 'ok' ? 'check' : tone === 'bad' ? 'x' : 'history'} size={16} />
        <span {...stylex.props(styles.eventTitle)}>
          {verdict}: {what}
        </span>
        <When t={decidedAt(it) ?? it.at} />
      </span>
    </div>
  );
}

const DECISION: Record<string, { icon: string; what: (it: CaseItem) => string }> = {
  approval: { icon: 'alert', what: (it) => `Approval: ${it.action || it.text || ''}` },
  credential: { icon: 'key', what: (it) => `Login to DM: ${it.text || ''}` },
  edit: { icon: 'edit', what: (it) => `Edit of a message${it.label ? ` to ${it.label}` : ''}` },
  poll_change: { icon: 'poll', what: () => 'Poll change' },
  review: { icon: 'eye', what: (it) => `Sent to PR review: ${it.text || ''}` },
};

function Item({ it, who, me, asked }: { it: CaseItem; who: string; me: string; asked?: boolean }) {
  const line = lineOf(it, who, me);
  if (!line || it.state === 'silent') {
    const d = DECISION[it.kind] ?? { icon: 'check', what: () => `Nothing to say: ${it.text || ''}` };
    const head = (
      <span {...stylex.props(styles.eventHead)}>
        <span {...stylex.props(styles.eventIcon)}>
          <Icon name={d.icon} size={14} />
        </span>
        <span {...stylex.props(styles.eventTitle)}>{d.what(it)}</span>
        <Inline gap="sm">
          <State it={it} asked={asked} />
          <When t={it.at} />
        </Inline>
      </span>
    );
    // the details (what exactly would run, the agent's note) fold under the row, a tap away
    return (
      <div {...stylex.props(styles.event)} aria-label={d.what(it)}>
        {it.details || it.note ? (
          <FoldRow summary={head}>
            <div {...stylex.props(styles.eventMore)}>
              {it.details && <Markdown text={it.details} />}
              {it.note && <span {...stylex.props(styles.note)}>{it.note}</span>}
            </div>
          </FoldRow>
        ) : (
          head
        )}
      </div>
    );
  }
  const look = { theirs: styles.theirs, ours: styles.ours, private: styles.private }[line.side];
  return (
    <article {...stylex.props(styles.msg, look)} aria-label={`${line.from} to ${line.to}`}>
      <div {...stylex.props(styles.head)}>
        <span {...stylex.props(styles.from)}>{line.from}</span>
        <Icon name="arrow" size={12} />
        <span>{line.to}</span>
        {line.side === 'private' && <span {...stylex.props(styles.tag)}>private</span>}
        {it.side && <span {...stylex.props(styles.tag)}>side answer</span>}
        {it.question && <span {...stylex.props(styles.tag)}>question</span>}
        <State it={it} />
        <When t={it.at} />
      </div>
      {it.text && (
        <div {...stylex.props(styles.text)}>
          <Markdown text={it.text} />
        </div>
      )}
      {filesLine(it) && <span {...stylex.props(styles.note)}>Files: {filesLine(it)}</span>}
      {it.note && it.state !== 'sent' && <span {...stylex.props(styles.note)}>{it.note}</span>}
    </article>
  );
}

/** "a.xlsx · run.sh held (file type not allowed)": an outgoing message's files with any state but sent, or the names
 * of the files someone sent in. */
function filesLine(it: CaseItem): string {
  if (it.attachments?.length) {
    return it.attachments
      .map((a) => (a.state === 'sent' ? a.name : `${a.name} ${a.state}${a.note ? ` (${a.note})` : ''}`))
      .join(' · ');
  }
  return it.files?.join(', ') ?? '';
}

function Waiting({ t }: { t: Task }) {
  const app = useChatApp();
  const items = waitingOnYou(t);
  if (!items.length) return null;
  return (
    <div {...stylex.props(styles.waiting)}>
      <div {...stylex.props(styles.waitingHead)}>
        <span {...stylex.props(styles.waitingTitle)}>
          <Icon name="alert" size={16} />
          {plural(items.length, 'thing')} waiting on you
        </span>
        {t.caseLink && <LinkButton label={`Decide in ${app.name}`} icon={app.icon} to={t.caseLink} small />}
      </div>
      <ul {...stylex.props(styles.waitingList)}>
        {items.map((it) => (
          <li key={it.seq}>{it.kind === 'approval' ? it.action : `${it.label ? `To ${it.label}: ` : ''}${it.text}`}</li>
        ))}
      </ul>
    </div>
  );
}

function CaseRow({ t, me }: { t: Case; me: string }) {
  const app = useChatApp();
  const [label, tone] = t.phase ? PHASE_PILL[t.phase] : ['Unknown', 'idle' as const];
  const who = t.requester || 'Someone';
  const waiting = waitingOnYou(t).length;
  const copying = copyLabel(t);
  const ledger = ledgerLines(t, who, me, app.id);
  // their picture and where it happened, from the saved thread when there is one
  const theirLine = theirs(t).find((l) => l.who === who && l.avatar);
  const where = theirs(t)[0]?.where;
  return (
    <Expandable
      summary={
        <div {...stylex.props(styles.summary)}>
          {theirLine ? <Avatar name={who} src={theirLine.avatar} size={32} /> : <Badge name={who} size="sm" />}
          <div {...stylex.props(styles.who)}>
            <span {...stylex.props(styles.title)}>{t.title || firstAsk(t).split('\n')[0]}</span>
            <span {...stylex.props(styles.ask)}>
              {who}
              {where ? ` · ${where}` : ''}
              {t.party === 'errand' && <span {...stylex.props(styles.tag)}>errand</span>}
            </span>
          </div>
          <div {...stylex.props(styles.side)}>
            <div {...stylex.props(styles.pills)}>
              {waiting > 0 && t.phase !== 'waiting_owner' && <Pill tone="warn">{waiting} for you</Pill>}
              {copying && (
                <Pill tone="info" dot>
                  {copying}
                </Pill>
              )}
              <Pill tone={tone} dot={t.open}>
                {label}
              </Pill>
            </div>
            <When t={lastAt(t)} />
          </div>
        </div>
      }
    >
      <div {...stylex.props(styles.body)}>
        <CaseSummary t={t} me={me} />
        <Waiting t={t} />
        <Conversation
          t={t}
          lines={theirs(t).length ? theirs(t) : ledger.filter((l) => l.side === 'thread')}
          talk={privateTalk(t).length ? privateTalk(t) : ledger.filter((l) => l.side === 'private')}
          events={ledgerEvents(t, who, me).flatMap((it) => {
            // asked, then decided, each at its own time: a decision never shows before its question
            const decided = decidedAt(it);
            const asked = { key: String(it.seq), at: it.at, node: <Item it={it} who={who} me={me} asked={decided !== null} /> };
            return decided === null ? [asked] : [asked, { key: `${String(it.seq)}d`, at: decided, node: <Decided it={it} /> }];
          })}
          me={me}
        />
        <div {...stylex.props(styles.foot)}>
          {t.route && (
            <span {...stylex.props(styles.route)} title={t.route.why}>
              <Icon name="files" size={14} />
              {routeLine(t.route)}
            </span>
          )}
          <div {...stylex.props(styles.links)}>
            {t.caseLink && <LinkButton label={`Case in ${app.name}`} icon={app.icon} to={t.caseLink} small />}
            {t.slack && (
              <LinkButton label={t.party === 'errand' ? 'Your thread' : 'Their thread'} icon={app.icon} to={t.slack} small />
            )}
            {t.t3 && <LinkButton label="Open in T3" icon="chat" to={t.t3} small />}
          </div>
        </div>
      </div>
    </Expandable>
  );
}

/** Every conversation someone else has with the companion: what came in, what went out (and what became of it), your
 *  private exchange with the companion, and what waits on you. */
export function Cases({ name, counts, me }: { name: string; counts: CaseCounts; me: string }) {
  const [filter, setFilter] = useState<CaseFilter>(counts.you ? 'you' : 'all');
  const [count, setCount] = useState(PAGE);
  // the hub counts every filter in the database and sends one page: never every task
  const query = useCompanionCases(name, filter, count);
  const page = query.data;
  const shown = page?.cases ?? [];
  const n = page?.counts ?? counts;
  const left = (page?.total ?? 0) - shown.length;
  if (!page) return <Loading />;
  return (
    <Section
      title="Cases"
      icon="chat"
      sub={`Conversations colleagues and errands have with ${me}. Private lines are between you and ${me} only.`}
      right={
        <Inline gap="md">
          <Segments<CaseFilter>
            label="Show"
            value={filter}
            onChange={(f) => {
              setFilter(f);
              setCount(PAGE);
            }}
            options={[
              { value: 'you', label: 'Needs you', count: n.you },
              { value: 'open', label: 'Open', count: n.open },
              { value: 'all', label: 'All', count: n.all },
            ]}
          />
        </Inline>
      }
    >
      {shown.length ? (
        <div {...stylex.props(styles.list)}>
          {shown.map((t) => (
            <CaseRow key={t.id} t={t} me={me} />
          ))}
          {left > 0 && (
            <Button
              label={`Show ${Math.min(left, PAGE)} more · ${left} older`}
              icon="history"
              onClick={() => {
                setCount((n) => n + PAGE);
              }}
            />
          )}
        </div>
      ) : (
        <Empty
          title={filter === 'all' ? 'No cases yet' : 'Nothing here'}
          text={
            filter === 'all'
              ? `When a colleague messages ${me}, the conversation shows up here.`
              : filter === 'you'
                ? 'Nothing waits on you.'
                : 'No case is open.'
          }
          icon="chat"
        />
      )}
    </Section>
  );
}

/** 'Copying 40/144' while the DM copy fills, else 'Clearing 149/6710' while an old copy is deleted; '' when neither. */
function copyLabel(t: Task): string {
  const [copied, total] = fraction(t.copied);
  const [cleared, old] = fraction(t.clearing);
  if (total > copied) return `Copying ${copied}/${total}`;
  return old ? `Clearing old copy ${cleared}/${old}` : '';
}
