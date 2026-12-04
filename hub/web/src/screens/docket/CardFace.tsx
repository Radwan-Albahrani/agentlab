import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import type { DocketBoard, DocketCard, DocketStatus } from '../../api/types';
import {
  ageIn,
  assigneeName,
  dueState,
  isRunning,
  PRIORITY_LABEL,
  sec,
  stageLabel,
  stageTone,
  WAITS_LABEL,
  ymd,
} from '../../lib/docket';
import { ago, dayMonth } from '../../lib/format';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { Pressable } from '../../ui/Button';
import { Check } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { LabelPill, PriorityIcon } from '../../ui/marks';
import type { MenuEntry } from '../../ui/Menu';
import { LiveLine } from '../../ui/motion';
import { Avatar, Badge } from '../../ui/status';
import { StatusMark } from './pickers';

const styles = stylex.create({
  card: {
    position: 'relative',
    display: 'grid',
    gap: space.xs,
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: colors.line, ':hover': colors.line2 },
    backgroundColor: colors.panel,
    minWidth: 0,
    overflow: 'hidden',
    transitionProperty: 'border-color',
    transitionDuration: '120ms',
    // a long column lays out and paints only the cards near the view
    contentVisibility: 'auto',
    containIntrinsicSize: 'auto 96px',
  },
  // what needs you is framed in amber, whole; never a stripe or a fill
  cardYou: { borderColor: { default: colors.warnLine, ':hover': colors.warn } },
  cardStuck: { borderColor: { default: colors.badLine, ':hover': colors.bad } },
  top: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    minWidth: 0,
    minHeight: 22,
    fontSize: text.xs,
    color: colors.faint,
  },
  key: {
    fontFamily: font.mono,
    fontSize: text.xxs,
    color: colors.faint,
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  grow: { flexGrow: 1, minWidth: 0 },
  // the title opens the card; its ::after stretches over the whole card so a tap anywhere opens it
  open: {
    appearance: 'none',
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: 'inherit',
    fontSize: text.base,
    fontWeight: 500,
    lineHeight: 1.35,
    textAlign: 'start',
    cursor: 'pointer',
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
    overflowWrap: 'anywhere',
    '::after': { content: '""', position: 'absolute', inset: 0, borderRadius: radius.lg },
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.accent,
    outlineOffset: 2,
  },
  spoken: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
  // its marks: priority, labels, sub-issues, comments and the due date, wrapping rather than cut off
  marks: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.sm,
    rowGap: space.xxs,
    minWidth: 0,
    fontSize: text.xs,
    color: colors.faint,
  },
  meta: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  due: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    height: 22,
    paddingInline: space.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    whiteSpace: 'nowrap',
  },
  dueOverdue: { color: colors.bad, borderColor: colors.badLine },
  dueSoon: { color: colors.warn, borderColor: colors.warnLine },
  // what it waits on, its run and its PR wrap onto more lines rather than cut off
  foot: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.sm,
    rowGap: space.xxs,
    minWidth: 0,
    fontSize: text.xs,
    color: colors.muted,
  },
  // controls on a card sit over the stretched title
  above: { position: 'relative', zIndex: 1, display: 'inline-flex', alignItems: 'center', gap: space.xs, flexShrink: 0 },
  // the grip's whole target reaches into the card's padding: its icon lines up with the title, the row keeps its height
  handle: { marginInlineStart: `calc(-1 * ${space.md})`, marginBlock: `calc(-1 * ${space.md})` },
  status: { display: 'inline-flex', alignItems: 'center', gap: space.xxs, minWidth: 0, whiteSpace: 'nowrap' },
  statusText: { whiteSpace: 'normal' },
  // a PR's number, verdict and CI break between them in a narrow column
  statusWraps: { flexWrap: 'wrap' },
  you: { color: colors.warn, fontWeight: 600 },
  stuck: { color: colors.bad, fontWeight: 600 },
  someone: { color: colors.muted },
  info: { color: colors.info },
  ok: { color: colors.ok },
  bad: { color: colors.bad },
  warn: { color: colors.warn },
  idle: { color: colors.muted },
  // the agent's mark: its badge and name when the card is the agent's, a faint offer to assign when not
  agent: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    flexShrink: 0,
    minHeight: { default: 24, [media.coarse]: 32 },
    minWidth: { default: 24, [media.coarse]: 32 },
    justifyContent: 'center',
    paddingInline: space.xs,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    fontFamily: 'inherit',
    fontSize: text.xs,
    fontWeight: 500,
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 1,
  },
  agentOn: { borderColor: colors.line2, backgroundColor: colors.raised, color: colors.fg, paddingInlineEnd: space.sm },
  agentOff: {
    borderColor: { default: 'transparent', ':hover': colors.line },
    backgroundColor: 'transparent',
    color: { default: colors.faint, ':hover': colors.fg },
  },
  // a list row, one line as Linear's: on a phone the status, identifier, title, then priority and who has it
  row: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: {
      default: '22px 16px 14px 64px minmax(0, 1fr) auto auto',
      [media.phone]: '16px auto minmax(0, 1fr) auto',
    },
    gridTemplateAreas: {
      default: '"pick prio status key title marks meta"',
      [media.phone]: '"status key title meta"',
    },
    alignItems: 'center',
    columnGap: { default: space.md, [media.phone]: space.sm },
    rowGap: space.xxs,
    paddingBlock: { default: space.sm, [media.phone]: space.xs },
    // the hub's row inset
    paddingInline: space.xxl,
    minHeight: { default: 40, [media.coarse]: 48 },
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    minWidth: 0,
  },
  // once picking has begun a phone's rows show their boxes too
  rowPicking: {
    gridTemplateColumns: { default: null, [media.phone]: '22px 16px auto minmax(0, 1fr) auto' },
    gridTemplateAreas: { default: null, [media.phone]: '"pick status key title meta"' },
  },
  rowPrio: { gridArea: 'prio', display: { default: 'flex', [media.phone]: 'none' }, alignItems: 'center' },
  rowStatus: { gridArea: 'status', display: 'flex', alignItems: 'center', justifyContent: 'center' },
  rowKey: { gridArea: 'key', display: 'block', minWidth: { default: null, [media.phone]: 44 } },
  // WebKit clamps no button: the title inside it clamps itself
  clamp: { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
  clampOne: { WebkitLineClamp: 1 },
  rowTitle: { gridArea: 'title', WebkitLineClamp: 1, fontSize: { default: text.body, [media.phone]: text.base } },
  rowMarks: {
    gridArea: 'marks',
    display: { default: 'flex', [media.phone]: 'none' },
    alignItems: 'center',
    gap: space.xxs,
    minWidth: 0,
    maxWidth: 260,
    overflow: 'hidden',
  },
  rowMeta: {
    gridArea: 'meta',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexWrap: { default: 'wrap', [media.phone]: 'nowrap' },
    gap: space.sm,
    fontSize: text.xs,
    color: colors.faint,
  },
  rowPhoneOnly: { display: { default: 'none', [media.phone]: 'inline-flex' }, alignItems: 'center' },
  rowDeskOnly: { display: { default: 'contents', [media.phone]: 'none' } },
  rowPick: { gridArea: 'pick', display: { default: 'flex', [media.phone]: 'none' }, alignItems: 'center' },
  rowPickShown: { display: 'flex' },
  // above the stretched title, so a press on the box selects rather than opens
  pick: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    opacity: {
      default: 0,
      ':focus-within': 1,
      [stylex.when.ancestor(':hover')]: 1,
      [stylex.when.ancestor(':focus-within')]: 1,
    },
    transitionProperty: 'opacity',
    transitionDuration: '120ms',
  },
  pickShown: { opacity: 1 },
  cardPicked: { borderColor: { default: colors.accent, ':hover': colors.accent } },
});

/** Text for a screen reader alone, where a mark says it to the eye. */
export const SpokenOnly = ({ children }: { children: string }) => <span {...stylex.props(styles.spoken)}>{children}</span>;

/** Who the card waits on, as an icon and a word (never colour alone); nothing when it waits on no one. */
export function Waits({ card }: { card: DocketCard }) {
  const w = card.waitsOn;
  if (!w) return null;
  const icon = w === 'you' ? 'alert' : w === 'stuck' ? 'x' : 'clock';
  return (
    <span {...stylex.props(styles.status, styles[w])}>
      <Icon name={icon} size={13} />
      <span {...stylex.props(styles.statusText)}>{WAITS_LABEL[w]}</span>
    </span>
  );
}

/** Where its run stands: "Planning · 2 min", or nothing before a run. */
export function RunLine({ card, now }: { card: DocketCard; now: number }) {
  if (!card.stage) return null;
  const tone = stageTone(card);
  return (
    <span {...stylex.props(styles.status, styles[tone])}>
      {isRunning(card) && card.waitsOn !== 'you' ? <Icon name="bot" size={13} /> : null}
      <span {...stylex.props(styles.statusText)}>
        {stageLabel(card.stage)}
        {isRunning(card) ? ` · ${ago(sec(card.updated), now)}` : ''}
      </span>
    </span>
  );
}

/** The pull request's number, its repository in the hint. */
export function PrLine({ card }: { card: DocketCard }) {
  if (!card.pr) return null;
  return (
    <span {...stylex.props(styles.status, styles.idle, styles.statusWraps)} title={card.pr.repo}>
      <Icon name="pr" size={13} />
      <span>#{card.pr.number}</span>
    </span>
  );
}

/** A call about the issue that waits on another try, or ran out of them, with its reason. */
export function JobLine({ d, card }: { d: Pick<DocketBoard, 'jobs'>; card: DocketCard }) {
  const job = d.jobs.find((j) => j.issue === card.id)?.job;
  if (!job) return null;
  const failed = job.state === 'failed';
  return (
    <span {...stylex.props(styles.status, failed ? styles.bad : styles.warn)} title={job.failedReason ?? undefined}>
      <Icon name={failed ? 'alert' : 'refresh'} size={13} />
      <span {...stylex.props(styles.statusText)}>
        {failed ? `${job.title} failed` : `Retrying ${job.title.toLowerCase()} · try ${job.attempt + 1} of ${job.attempts}`}
        {failed && job.failedReason ? `: ${job.failedReason}` : ''}
      </span>
    </span>
  );
}

/** The agent's mark, which is also its switch: its badge and name (the companion's when it works as one) when the
 * card is assigned to an agent, a faint offer to give it to the viewer's agent when not. */
export function AgentToggle({ card, onToggle }: { card: DocketCard; onToggle?: () => unknown }) {
  const a = card.assignee;
  const on = a?.kind === 'agent';
  const name = on ? card.assigneeName || a.agent : '';
  if (!on && !onToggle) return null;
  if (!onToggle)
    return (
      <span {...stylex.props(styles.agent, styles.agentOn)}>
        <Badge name={name} size="xxs" />
        {name}
      </span>
    );
  return (
    <Pressable
      look={[styles.agent, on ? styles.agentOn : styles.agentOff]}
      onClick={onToggle}
      label={on ? `Assigned to ${name}: take “${card.title}” off it` : `Assign “${card.title}” to your agent`}
    >
      {on ? <Badge name={name} size="xxs" /> : <Icon name="bot" size={14} />}
      {on ? name : null}
    </Pressable>
  );
}

/** Its Linear sync when not settled: "syncing" or "not synced" (`short`: the icon alone, the word for a screen
 * reader, where the card's top row has no room). */
function SyncMark({ card, short }: { card: DocketCard; short?: boolean }) {
  const synced = card.linear.synced;
  if (synced === 'ok' || synced === '') return null;
  const pending = synced === 'pending';
  const word = pending ? 'syncing' : 'not synced';
  return (
    <span {...stylex.props(styles.status, pending ? styles.idle : styles.bad)} title={word}>
      <Icon name={pending ? 'refresh' : 'alert'} size={12} />
      {short ? <SpokenOnly>{word}</SpokenOnly> : word}
    </span>
  );
}

/** The due date as a small chip: red once it has passed, amber when it is close. `now` in seconds. */
export function DueChip({ due, now }: { due: string; now: number }) {
  if (!due) return null;
  const state = dueState(due, ymd(new Date(now * 1000)));
  return (
    <span {...stylex.props(styles.due, state === 'overdue' && styles.dueOverdue, state === 'soon' && styles.dueSoon)}>
      <Icon name="calendar" size={12} />
      {dayMonth(due)}
      {state === 'overdue' && <SpokenOnly>, overdue</SpokenOnly>}
    </span>
  );
}

/** Its smaller marks: sub-issues done of all, comments, the due date. */
function Counts({ card, now }: { card: DocketCard; now: number }) {
  const [done, all] = card.children;
  return (
    <>
      {all > 0 && (
        <span {...stylex.props(styles.meta)} title="Sub-issues done">
          <Icon name="layers" size={12} />
          {done}/{all}
          <SpokenOnly> sub-issues done</SpokenOnly>
        </span>
      )}
      {card.comments > 0 && (
        <span {...stylex.props(styles.meta)}>
          <Icon name="chat" size={12} />
          {card.comments}
          <SpokenOnly>{card.comments === 1 ? ' comment' : ' comments'}</SpokenOnly>
        </span>
      )}
      {card.blocked && (
        <span {...stylex.props(styles.meta, styles.bad)}>
          <Icon name="alert" size={12} />
          Blocked
        </span>
      )}
      <DueChip due={card.due} now={now} />
    </>
  );
}

export interface CardHandlers {
  onOpen: (id: string) => void;
  onAssign?: (card: DocketCard) => unknown; // gives it to the viewer's agent, or takes it off an agent
  onSelect?: (id: string, shift: boolean) => void;
}

/** Whether a card is selected, and whether its box shows without a hover (something is selected, or a phone's list). */
export interface Picking {
  selected?: boolean;
  showPick?: boolean;
}

/** The card's selection box: it shows on hover or focus, and always once picking has begun. */
function PickBox({ card, selected, showPick, onSelect }: { card: DocketCard } & Picking & Pick<CardHandlers, 'onSelect'>) {
  if (!onSelect) return null;
  return (
    <span {...stylex.props(styles.pick, (selected === true || showPick === true) && styles.pickShown)}>
      <Check
        on={selected === true}
        label={`Select “${card.title}”`}
        onToggle={(shift) => {
          onSelect(card.id, shift);
        }}
      />
    </span>
  );
}

const colorOf = (d: DocketBoard, name: string) => d.labels.find((l) => l.name.toLowerCase() === name.toLowerCase())?.color ?? '';

/** The person it is assigned to, as a face (an agent shows as its own mark). */
function Assignee({ d, card }: { d: DocketBoard; card: DocketCard }) {
  const a = card.assignee;
  if (a?.kind !== 'person') return null;
  const name = assigneeName(a, card.assigneeName, d.me);
  return (
    <span title={name}>
      <Avatar name={card.assigneeName || a.email} size={20} />
      <SpokenOnly>{`Assigned to ${name}`}</SpokenOnly>
    </span>
  );
}

/** A card on the board, like Linear's: its identifier, the person on it and the agent's mark; the title (two
 * lines); priority, labels, sub-issues, comments and the due date; where its run stands and whom it waits on. A
 * running card has the live line along its foot. */
export function CardFace({
  d,
  card,
  now,
  onOpen,
  onAssign,
  onSelect,
  selected,
  showPick,
  handle,
}: { d: DocketBoard; card: DocketCard; now: number; handle?: ReactNode } & CardHandlers & Picking) {
  const running = isRunning(card) && card.waitsOn === '';
  const job = d.jobs.some((j) => j.issue === card.id);
  const pipeline = !!(card.waitsOn || card.stage || card.pr || job);
  return (
    <div
      {...stylex.props(
        stylex.defaultMarker(),
        styles.card,
        card.waitsOn === 'you' && styles.cardYou,
        card.waitsOn === 'stuck' && styles.cardStuck,
        selected === true && styles.cardPicked,
      )}
    >
      <div {...stylex.props(styles.top)}>
        {/* a phone's grip to reorder it, inside the card so the card keeps the page's edges */}
        {handle && <span {...stylex.props(styles.above, styles.handle)}>{handle}</span>}
        {(showPick === true || selected === true) && <PickBox card={card} selected={selected} showPick onSelect={onSelect} />}
        <span {...stylex.props(styles.key)}>{card.identifier}</span>
        <SyncMark card={card} short />
        <span {...stylex.props(styles.grow)} />
        <span {...stylex.props(styles.above)}>
          <Assignee d={d} card={card} />
          <AgentToggle card={card} onToggle={onAssign && (() => onAssign(card))} />
        </span>
      </div>
      <Pressable
        look={styles.open}
        onClick={() => {
          onOpen(card.id);
        }}
      >
        <span data-open={card.id} {...stylex.props(styles.clamp)}>
          {card.title}
        </span>
      </Pressable>
      <div {...stylex.props(styles.marks)}>
        {card.priority > 0 && (
          <PriorityIcon priority={card.priority} label={`${PRIORITY_LABEL[card.priority]} priority`} size={14} />
        )}
        {card.labels.map((l) => (
          <LabelPill key={l} name={l} color={colorOf(d, l) || 'currentColor'} />
        ))}
        <Counts card={card} now={now} />
      </div>
      {pipeline && (
        <div {...stylex.props(styles.foot)}>
          <Waits card={card} />
          {card.waitsOn !== 'you' && card.waitsOn !== 'stuck' && <RunLine card={card} now={now} />}
          {card.pr && <PrLine card={card} />}
          <JobLine d={d} card={card} />
        </div>
      )}
      {running && <LiveLine />}
    </div>
  );
}

/** A card as one dense row of the list: priority, status, identifier, title, labels, then its marks, run, person and
 * the agent's mark (the title over them on a phone). */
export function CardRow({
  d,
  card,
  status,
  now,
  onOpen,
  onAssign,
  onSelect,
  selected,
  showPick,
}: { d: DocketBoard; card: DocketCard; status: DocketStatus | undefined; now: number } & CardHandlers & Picking) {
  const running = isRunning(card) && card.waitsOn === '';
  const agent = card.assignee?.kind === 'agent' ? card.assigneeName || card.assignee.agent : '';
  const urgent = card.waitsOn === 'you' || card.waitsOn === 'stuck';
  const failed = d.jobs.some((j) => j.issue === card.id && j.job.state === 'failed');
  return (
    <div {...stylex.props(stylex.defaultMarker(), styles.row, showPick === true && styles.rowPicking)}>
      <span {...stylex.props(styles.rowPick, showPick === true && styles.rowPickShown)}>
        <PickBox card={card} selected={selected} showPick={showPick} onSelect={onSelect} />
      </span>
      <span {...stylex.props(styles.rowPrio)}>
        <PriorityIcon priority={card.priority} label={`${PRIORITY_LABEL[card.priority]} priority`} size={14} />
      </span>
      <span {...stylex.props(styles.rowStatus)}>
        <StatusMark status={status} />
      </span>
      <span {...stylex.props(styles.key, styles.rowKey)}>{card.identifier}</span>
      <Pressable
        look={[styles.open, styles.rowTitle]}
        onClick={() => {
          onOpen(card.id);
        }}
      >
        <span data-open={card.id} {...stylex.props(styles.clamp, styles.clampOne)}>
          {card.title}
        </span>
      </Pressable>
      <span {...stylex.props(styles.rowMarks)}>
        {card.labels.map((l) => (
          <LabelPill key={l} name={l} color={colorOf(d, l) || 'currentColor'} />
        ))}
      </span>
      <span {...stylex.props(styles.rowMeta)}>
        {urgent && (
          <span {...stylex.props(styles.rowPhoneOnly, styles[card.waitsOn as 'you' | 'stuck'])}>
            <Icon name={card.waitsOn === 'you' ? 'alert' : 'x'} size={15} />
            <SpokenOnly>{WAITS_LABEL[card.waitsOn as 'you' | 'stuck']}</SpokenOnly>
          </span>
        )}
        {failed && !urgent && (
          <span {...stylex.props(styles.rowPhoneOnly, styles.bad)}>
            <Icon name="alert" size={15} />
            <SpokenOnly>A call failed</SpokenOnly>
          </span>
        )}
        {card.priority > 0 && (
          <span {...stylex.props(styles.rowPhoneOnly)}>
            <PriorityIcon priority={card.priority} label={`${PRIORITY_LABEL[card.priority]} priority`} size={15} />
          </span>
        )}
        <span {...stylex.props(styles.rowDeskOnly)}>
          <Waits card={card} />
          {!urgent && <RunLine card={card} now={now} />}
          {card.pr && <PrLine card={card} />}
          <JobLine d={d} card={card} />
          <SyncMark card={card} />
          <Counts card={card} now={now} />
          <span title="In this status">{ageIn(card, now)}</span>
        </span>
        <span {...stylex.props(styles.above)}>
          <Assignee d={d} card={card} />
          <span {...stylex.props(styles.rowDeskOnly)}>
            <AgentToggle card={card} onToggle={onAssign && (() => onAssign(card))} />
          </span>
          {agent && (
            <span {...stylex.props(styles.rowPhoneOnly)}>
              <Badge name={agent} size="xxs" />
              <SpokenOnly>{`Assigned to ${agent}`}</SpokenOnly>
            </span>
          )}
        </span>
      </span>
      {running && <LiveLine />}
    </div>
  );
}

/** What a long press (or right-click) on a card offers: moving it without a drag, and its quick actions (a viewer
 * only opens it). */
export function cardMenu(
  card: DocketCard,
  statuses: DocketStatus[],
  act: { open: () => void; move?: (status: string) => void; assign?: () => void; select?: () => void; selected?: boolean },
): MenuEntry[] {
  const { move, assign } = act;
  return [
    { label: 'Open', icon: 'arrow', onSelect: act.open },
    ...(act.select ? [{ label: act.selected ? 'Deselect' : 'Select', icon: 'multiple', onSelect: act.select }] : []),
    ...(move
      ? statuses
          .filter((s) => s.id !== card.status)
          .map((s) => ({
            label: `Move to ${s.name}`,
            icon: 'next',
            onSelect: () => {
              move(s.id);
            },
          }))
      : []),
    ...(assign
      ? [
          {
            label: card.assignee?.kind === 'agent' ? 'Take off the agent' : 'Assign to your agent',
            icon: 'bot',
            onSelect: assign,
          },
        ]
      : []),
  ];
}
