import * as stylex from '@stylexjs/stylex';
import { type ReactNode, useState } from 'react';
import { useCompanion, useCompanionCases, useWholeTask } from '../../api/queries';
import type { Case, CaseCounts, CaseItem, Faces, ItemState, Task } from '../../api/types';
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
import { clock, dayLabel, timeOfDay } from '../../lib/format';
import { colors, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button, LinkButton, Peek } from '../../ui/Button';
import { Disclosure } from '../../ui/controls';
import { Expandable } from '../../ui/Expandable';
import { Icon } from '../../ui/Icon';
import { Inline } from '../../ui/layout';
import { Select } from '../../ui/Select';
import { Empty, Loading, Section, type SectionViews } from '../../ui/page';
import { Avatar, Badge, Pill, type Tone } from '../../ui/status';
import { When } from '../../ui/When';
import { useChatApp } from './chatApp';
import {
  CaseSummary,
  Conversation,
  Face,
  privateTalk,
  RowFiles,
  RowHead,
  RowTag,
  RowText,
  SeenBy,
  theirs,
  TimelineRow,
} from './Conversation';
import { Markdown } from '../../ui/Markdown';

const PAGE = 25; // cases shown at first, and per "Show more"

const styles = stylex.create({
  list: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: space.md },
  summary: { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', gap: space.lg },
  who: { display: 'grid', gap: space.xxxs, minWidth: 0 },
  // what the case is about, one line (two on a phone); who and where under it
  title: {
    fontWeight: 600,
    overflow: 'hidden',
    overflowWrap: 'anywhere',
    textOverflow: 'ellipsis',
    whiteSpace: { default: 'nowrap', [media.phone]: 'normal' },
    display: { default: null, [media.phone]: '-webkit-box' },
    WebkitLineClamp: { default: null, [media.phone]: 2 },
    WebkitBoxOrient: { default: null, [media.phone]: 'vertical' },
  },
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
  // what needs the owner, on top: decided on the Work tab or in the chat app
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
  waitingTitle: { fontWeight: 600, display: 'flex', alignItems: 'center', gap: space.sm },
  waitingList: { margin: 0, paddingInlineStart: space.xl, display: 'grid', gap: space.xxs, fontSize: text.md },
  // an event's mark in the gutter, where a message has its sender's face
  mark: {
    display: 'grid',
    placeItems: 'center',
    width: 28,
    height: 28,
    borderRadius: radius.sm,
    backgroundColor: colors.sunk,
    color: colors.muted,
  },
  from: { fontWeight: 700 },
  to: { color: colors.muted, fontSize: text.md },
  what: { fontWeight: 600, overflowWrap: 'anywhere', fontSize: text.md },
  note: { fontSize: text.sm, color: colors.muted, overflowWrap: 'anywhere' },
  more: { display: 'grid', gap: space.xs, minWidth: 0, overflowWrap: 'anywhere', fontSize: text.md },
  // the answer to the row's question, under it: its word in the tone it ended in, and when
  decision: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space.sm,
    marginTop: space.xxs,
    paddingBlock: space.xxs,
    paddingInlineStart: space.md,
    borderLeftWidth: 2,
    borderLeftStyle: 'solid',
    fontSize: text.md,
  },
  verdict: { fontWeight: 600 },
  when: { color: colors.faint, fontSize: text.sm, fontVariantNumeric: 'tabular-nums' },
  ok: { borderLeftColor: colors.okLine, color: colors.ok },
  bad: { borderLeftColor: colors.badLine, color: colors.bad },
  warn: { borderLeftColor: colors.warnLine, color: colors.warn },
  info: { borderLeftColor: colors.infoLine, color: colors.info },
  idle: { borderLeftColor: colors.line2, color: colors.muted },
  tag: {
    fontSize: text.xxs,
    paddingInline: space.xs,
    borderRadius: radius.xs,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    color: colors.muted,
  },
  foot: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: space.sm, flexWrap: 'wrap' },
  route: { display: 'inline-flex', alignItems: 'center', gap: space.xs, color: colors.faint, fontSize: text.sm, minWidth: 0 },
  links: { display: 'flex', justifyContent: 'flex-end', gap: space.sm, flexWrap: 'wrap', marginInlineStart: 'auto' },
});

const lastAt = (t: Task) => t.items.at(-1)?.at ?? t.startedAt;

// a brief task keeps only its last item: not its first ask
const firstAsk = (t: Task) => (t.brief ? t.title : (t.items.find((i) => i.kind === 'in' && !i.private)?.text ?? t.title));

/** A state word, with how the item got there a tap away ("received 9:58 AM → needs you 9:58 AM → …"). */
function State({ it, children }: { it: CaseItem; children: ReactNode }) {
  return <Peek tip={itemHistory(it)}>{children}</Peek>;
}

// states that are an answer to what was asked (an approval's yes or no, a send that went out or was refused...)
const DECIDED: ItemState[] = ['approved', 'rejected', 'sent', 'applied', 'refused', 'replaced', 'withdrawn', 'failed', 'lost'];

/** When the item was decided, if it was after it was asked: the time of its last state change. */
function decidedAt(it: CaseItem): number | null {
  const last = it.history.at(-1);
  return last && DECIDED.includes(it.state) && last[1] > it.at + 1 ? last[1] : null;
}

// how a decision reads, by the state it ended in
const VERDICT: Partial<Record<ItemState, string>> = { approved: 'You approved', rejected: 'You declined' };

const DECISION_ICON: Record<Tone, string> = { ok: 'check', bad: 'x', warn: 'alert', info: 'history', idle: 'history' };

/** The answer to the row's question, attached under it: "You approved · 10:02 AM" (the weekday too on another day). */
function Decision({ it, at, what }: { it: CaseItem; at: number; what: string }) {
  const [label, tone] = ITEM_PILL[it.state];
  return (
    <div {...stylex.props(styles.decision, styles[tone])} aria-label={`Decision: ${what}`}>
      <Icon name={DECISION_ICON[tone]} size={14} />
      <State it={it}>
        <span {...stylex.props(styles.verdict)}>{VERDICT[it.state] ?? label}</span>
      </State>
      <span {...stylex.props(styles.when)}>{dayLabel(at) === dayLabel(it.at) ? timeOfDay(at) : clock(at)}</span>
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

/** An item that is more than a plain message (an approval, a login, an edit, a refused or held message), as a timeline
 * row: asked at its time, its state (or its decision, attached under it), its details a tap away. */
function Item({ it, t, who, me }: { it: CaseItem; t: Task; who: string; me: string }) {
  const line = it.state === 'silent' ? null : lineOf(it, t, who, me);
  const decided = decidedAt(it);
  const [label, tone] = ITEM_PILL[it.state];
  const state = decided === null && !(it.kind === 'in' || (it.state === 'sent' && line)) && (
    <State it={it}>
      <Pill tone={tone} dot={it.state === 'awaiting_owner'}>
        {label}
      </Pill>
    </State>
  );
  const time = timeOfDay(it.at);
  if (line) {
    const files = it.attachments?.length
      ? it.attachments.map((a) => (a.state === 'sent' ? a.name : `${a.name} ${a.state}${a.note ? ` (${a.note})` : ''}`))
      : (it.files ?? []);
    return (
      <TimelineRow
        gutter={<Face name={line.from} />}
        time={time}
        label={`${line.from} to ${line.to}`}
        mark={line.audience === 'you' ? 'private' : line.audience === 't3' ? 't3' : line.from === me ? 'ours' : undefined}
      >
        <RowHead>
          <span {...stylex.props(styles.from)}>{line.from}</span>
          <span {...stylex.props(styles.to)}>→ {line.to}</span>
          {/* who saw it, once it went: a held or refused one reached nobody */}
          {(it.state === 'sent' || it.state === 'received') && <SeenBy audience={line.audience} to={line.to} />}
          {it.side && <RowTag>side answer</RowTag>}
          {it.question && <RowTag>question</RowTag>}
          {state}
        </RowHead>
        {it.text && (
          <RowText>
            <Markdown text={it.text} />
          </RowText>
        )}
        <RowFiles files={files} />
        {it.note && it.state !== 'sent' && <span {...stylex.props(styles.note)}>{it.note}</span>}
        {decided !== null && <Decision it={it} at={decided} what={it.text || line.to} />}
      </TimelineRow>
    );
  }
  const d = DECISION[it.kind] ?? { icon: 'check', what: () => `Nothing to say: ${it.text || ''}` };
  return (
    <TimelineRow
      gutter={
        <span {...stylex.props(styles.mark)}>
          <Icon name={d.icon} size={14} />
        </span>
      }
      time={time}
      label={d.what(it)}
    >
      <RowHead>
        <span {...stylex.props(styles.what)}>{d.what(it)}</span>
        {state}
      </RowHead>
      {/* what exactly would run, the agent's note: a tap away */}
      {(it.details || it.note) && (
        <Disclosure label="Details">
          <div {...stylex.props(styles.more)}>
            {it.details && <Markdown text={it.details} />}
            {it.note && <span {...stylex.props(styles.note)}>{it.note}</span>}
          </div>
        </Disclosure>
      )}
      {decided !== null && <Decision it={it} at={decided} what={d.what(it).replace(/^Approval: /, '')} />}
    </TimelineRow>
  );
}

function Waiting({ t }: { t: Task }) {
  const items = waitingOnYou(t);
  if (!items.length) return null;
  return (
    <div {...stylex.props(styles.waiting)}>
      <span {...stylex.props(styles.waitingTitle)}>
        <Icon name="alert" size={16} />
        {items.length === 1 ? 'One thing needs you' : `${items.length} things need you`}
      </span>
      <ul {...stylex.props(styles.waitingList)}>
        {items.map((it) => (
          <li key={it.seq}>{it.kind === 'approval' ? it.action : `${it.label ? `To ${it.label}: ` : ''}${it.text}`}</li>
        ))}
      </ul>
    </div>
  );
}

/** An open case: what needs you, the conversation, its route and links (a brief case's whole ledger, fetched now). */
function CaseBody({ name, t: listed, me, look }: { name: string; t: Case; me: string; look: Look }) {
  const app = useChatApp();
  const t = useWholeTask(name, listed);
  const who = t.requester || 'Someone';
  const ledger = ledgerLines(t, who, me, app.id);
  // the saved threads when there are, else the ledger; what went to T3 is only ever in the ledger
  const lines = theirs(t).length ? theirs(t) : ledger.thread;
  const talk = privateTalk(t).length ? privateTalk(t) : ledger.you;
  const events = ledgerEvents(t, who, me).map((it) => ({
    key: String(it.seq),
    at: it.at,
    node: <Item it={it} t={t} who={who} me={me} />,
  }));
  // one way to the chat app: your copy of the case (where you decide), else their thread
  const link = t.caseLink || t.slack;
  const shown = lines.length + talk.length + ledger.t3.length + events.length > 0;
  return (
    <div {...stylex.props(styles.body)}>
      <CaseSummary t={t} me={me} />
      <Waiting t={t} />
      <Conversation
        t={t}
        lines={lines}
        talk={talk}
        agent={ledger.t3}
        events={events}
        me={me}
        who={who}
        link={link}
        faces={look.faces}
        profile={look.profile}
      />
      <div {...stylex.props(styles.foot)}>
        {t.route && (
          <Peek tip={t.route.why} look={styles.route}>
            <Icon name="files" size={14} />
            {routeLine(t.route)}
          </Peek>
        )}
        <div {...stylex.props(styles.links)}>
          {!shown && link && <LinkButton label={`Open in ${app.name}`} icon={app.icon} to={link} small />}
          {t.t3 && <LinkButton label="Open in T3" icon="chat" to={t.t3} small />}
        </div>
      </div>
    </div>
  );
}

/** How the case views draw people and the companion: the chat app's pictures, and the companion's profile (its mark). */
interface Look {
  faces?: Faces;
  profile: string;
}

function CaseRow({ name, t, me, look }: { name: string; t: Case; me: string; look: Look }) {
  const [label, tone] = t.phase ? PHASE_PILL[t.phase] : ['Unknown', 'idle' as const];
  const who = t.requester || 'Someone';
  const waiting = waitingOnYou(t).length;
  const copying = copyLabel(t);
  // their picture (the saved thread's, else the chat app's) and where it happened
  const face = theirs(t).find((l) => l.who === who && l.avatar)?.avatar || look.faces?.people[who];
  const where = theirs(t)[0]?.where;
  return (
    <Expandable
      summary={
        <div {...stylex.props(styles.summary)}>
          {face ? <Avatar name={who} src={face} size={32} /> : <Badge name={who} size="sm" />}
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
              {waiting > 0 && t.phase !== 'waiting_owner' && <Pill tone="warn">{waiting} need you</Pill>}
              {copying && (
                <Pill tone="info" dot>
                  {copying}
                </Pill>
              )}
              <Pill tone={tone} dot={t.open}>
                {label}
              </Pill>
            </div>
            <When t={lastAt(t)} plain />
          </div>
        </div>
      }
    >
      {/* the panel mounts only while open */}
      <CaseBody name={name} t={t} me={me} look={look} />
    </Expandable>
  );
}

/** Every conversation someone else has with the companion: what came in, what went out (and what became of it), your
 *  private exchange with the companion, and what needs you. */
export function Cases({ name, counts, me, views }: { name: string; counts: CaseCounts; me: string; views?: SectionViews }) {
  const [filter, setFilter] = useState<CaseFilter>(counts.you ? 'you' : 'all');
  const [count, setCount] = useState(PAGE);
  // the hub counts every filter in the database and sends one page: never every task
  const query = useCompanionCases(name, filter, count);
  // the page's own companion query (already loaded): the pictures and the companion's mark
  const companion = useCompanion(name).data;
  const look = { faces: companion?.faces, profile: companion?.profile ?? '' };
  const page = query.data;
  const shown = page?.cases ?? [];
  const n = page?.counts ?? counts;
  const left = (page?.total ?? 0) - shown.length;
  if (!page) return <Loading />;
  return (
    <Section
      title="Cases"
      views={views}
      icon="chat"
      sub={`Conversations colleagues and errands have with ${me}. Private lines are between you and ${me} only.`}
      right={
        <Inline gap="md">
          <Select
            label="Show"
            value={filter}
            onChange={(f) => {
              setFilter(f as CaseFilter);
              setCount(PAGE);
            }}
            options={[
              { value: 'you', label: `Needs you · ${n.you}` },
              { value: 'open', label: `Open · ${n.open}` },
              { value: 'all', label: `All · ${n.all}` },
            ]}
          />
        </Inline>
      }
    >
      {shown.length ? (
        <div {...stylex.props(styles.list)}>
          {shown.map((t) => (
            <CaseRow key={t.id} name={name} t={t} me={me} look={look} />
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
                ? 'Nothing needs you.'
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
