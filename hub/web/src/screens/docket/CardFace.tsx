import * as stylex from '@stylexjs/stylex';
import type { DocketCard, DocketColumnId } from '../../api/types';
import { ageIn, COLUMN_IDS, isRunning, PRIORITY_LABEL, stageLabel, stageTone, WAITS_LABEL } from '../../lib/docket';
import { ago } from '../../lib/format';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { Pressable } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import type { MenuEntry } from '../../ui/Menu';
import { LiveLine } from '../../ui/motion';
import { Chip } from '../../ui/status';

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
  },
  // what needs you is framed in amber, whole; never a stripe or a fill
  cardYou: { borderColor: { default: colors.warnLine, ':hover': colors.warn } },
  cardStuck: { borderColor: { default: colors.badLine, ':hover': colors.bad } },
  top: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0, fontSize: text.xs, color: colors.faint },
  key: { fontFamily: font.mono, fontSize: text.xxs, color: colors.muted, whiteSpace: 'nowrap' },
  grow: { flexGrow: 1, minWidth: 0 },
  age: { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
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
  chips: { display: 'flex', flexWrap: 'wrap', gap: space.xxs, minWidth: 0 },
  // what it waits on, its run and its PR wrap onto more lines rather than cut off; the agent's mark stays at the end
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
  above: { position: 'relative', zIndex: 1, marginInlineStart: 'auto' },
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
  // the agent's mark: a chip when the card is the agent's, a faint outline offering it when not
  agent: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    flexShrink: 0,
    minHeight: { default: 26, [media.coarse]: 32 },
    paddingInline: space.sm,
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
  agentOn: { borderColor: colors.line2, backgroundColor: colors.raised, color: colors.fg },
  agentOff: {
    borderColor: { default: 'transparent', ':hover': colors.line },
    backgroundColor: 'transparent',
    color: { default: colors.faint, ':hover': colors.fg },
  },
  // priority: bars that fill as it rises, urgent a filled square with a mark
  bars: { display: 'inline-flex', alignItems: 'flex-end', gap: 1.5, height: 11, flexShrink: 0 },
  bar: { width: 3, borderRadius: 1, backgroundColor: colors.line2 },
  barOn: { backgroundColor: colors.muted },
  barHeight: (n: number) => ({ height: 4 + n * 2.5 }),
  urgent: {
    display: 'inline-grid',
    placeItems: 'center',
    width: 13,
    height: 13,
    borderRadius: 3,
    flexShrink: 0,
    fontSize: 10,
    fontWeight: 800,
    lineHeight: 1,
    color: colors.onFill,
    backgroundColor: colors.bad,
  },
  // a list row: one line on a desktop, the title over its marks on a phone
  row: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: { default: 'auto auto minmax(0, 1fr) auto auto auto', [media.phone]: 'auto minmax(0, 1fr)' },
    gridTemplateAreas: {
      default: '"prio key title chips status meta"',
      [media.phone]: '"prio title" ". foot"',
    },
    alignItems: 'center',
    columnGap: space.md,
    rowGap: space.xxs,
    paddingBlock: { default: space.sm, [media.phone]: space.md },
    paddingInline: space.lg,
    minHeight: { default: 40, [media.coarse]: 48 },
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    minWidth: 0,
  },
  rowPrio: { gridArea: 'prio', display: 'flex', alignItems: 'center', width: 13 },
  // one width for every row's key, so the titles line up down the list
  rowKey: { gridArea: 'key', width: 62, display: { default: 'block', [media.phone]: 'none' } },
  rowTitle: {
    gridArea: 'title',
    WebkitLineClamp: { default: 1, [media.phone]: 2 },
    fontSize: text.body,
  },
  rowChips: { gridArea: 'chips', display: { default: 'flex', [media.phone]: 'none' }, gap: space.xxs },
  rowStatus: {
    gridArea: 'status',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.md,
    rowGap: space.xxs,
    minWidth: 0,
    fontSize: text.xs,
  },
  rowMeta: {
    gridArea: 'meta',
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    marginInlineStart: { default: null, [media.phone]: 'auto' },
    fontSize: text.xs,
    color: colors.faint,
  },
  // a desktop's status and meta are cells of the row; a phone's share one line under the title
  rowFoot: {
    display: { default: 'contents', [media.phone]: 'flex' },
    gridArea: 'foot',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.md,
    rowGap: space.xxs,
    minWidth: 0,
  },
  rowPhoneKey: { display: { default: 'none', [media.phone]: 'inline' } },
});

export function PriorityMark({ priority }: { priority: DocketCard['priority'] }) {
  if (priority === 0) return null;
  const name = PRIORITY_LABEL[priority];
  const on = 5 - priority; // high 3, medium 2, low 1
  return (
    <>
      {priority === 1 ? (
        <span {...stylex.props(styles.urgent)} aria-hidden>
          !
        </span>
      ) : (
        <span {...stylex.props(styles.bars)} aria-hidden>
          {[1, 2, 3].map((n) => (
            <span key={n} {...stylex.props(styles.bar, styles.barHeight(n), n <= on && styles.barOn)} />
          ))}
        </span>
      )}
      <SpokenOnly>{`${name} priority`}</SpokenOnly>
    </>
  );
}

/** Text for a screen reader alone, where a mark says it to the eye. */
export const SpokenOnly = ({ children }: { children: string }) => <span {...stylex.props(styles.spoken)}>{children}</span>;

/** Who the card waits on, as an icon and a word (never colour alone); nothing when it waits on no one. */
export function Waits({ card }: { card: DocketCard }) {
  const w = card.waits_on;
  if (!w) return null;
  const icon = w === 'you' ? 'alert' : w === 'stuck' ? 'x' : 'clock';
  return (
    <span {...stylex.props(styles.status, styles[w])}>
      <Icon name={icon} size={13} />
      <span {...stylex.props(styles.statusText)}>{WAITS_LABEL[w]}</span>
    </span>
  );
}

/** Where its run stands: "Planning · 2 min ago", or nothing before a run. */
export function RunLine({ card, now }: { card: DocketCard; now: number }) {
  if (!card.stage) return null;
  const tone = stageTone(card);
  return (
    <span {...stylex.props(styles.status, styles[tone])}>
      {isRunning(card) && card.waits_on !== 'you' ? <Icon name="bot" size={13} /> : null}
      <span {...stylex.props(styles.statusText)}>
        {stageLabel(card.stage)}
        {card.live > 0 && isRunning(card) ? ` · ${ago(card.live, now)}` : ''}
      </span>
    </span>
  );
}

const VERDICT = { approve: 'approved', changes: 'changes asked', '': '' } as const;
const CI = { passing: 'CI passing', failing: 'CI failing', running: 'CI running', '': '' } as const;

/** The pull request: its number, the review's verdict and CI, each in the colour of what it means. */
export function PrLine({ card }: { card: DocketCard }) {
  if (!card.pr) return null;
  const number = card.pr.slice(card.pr.indexOf('#'));
  return (
    <span {...stylex.props(styles.status, styles.idle, styles.statusWraps)}>
      <Icon name="pr" size={13} />
      <span>{number}</span>
      {card.verdict && (
        <span {...stylex.props(card.verdict === 'approve' ? styles.ok : styles.warn)}>{VERDICT[card.verdict]}</span>
      )}
      {card.ci && (
        <span {...stylex.props(card.ci === 'passing' ? styles.ok : card.ci === 'failing' ? styles.bad : styles.info)}>
          · {CI[card.ci]}
        </span>
      )}
    </span>
  );
}

/** The agent's mark, which is also its switch: "Agent" when the card is assigned to it, an offer to assign when not. */
export function AgentToggle({ card, onToggle }: { card: DocketCard; onToggle: () => unknown }) {
  return (
    <span {...stylex.props(styles.above)}>
      <Pressable
        look={[styles.agent, card.agent ? styles.agentOn : styles.agentOff]}
        onClick={onToggle}
        label={card.agent ? `Assigned to the agent: take “${card.title}” off it` : `Assign “${card.title}” to the agent`}
      >
        <Icon name="bot" size={14} />
        {card.agent ? 'Agent' : null}
      </Pressable>
    </span>
  );
}

export interface CardHandlers {
  onOpen: (id: string) => void;
  onAssign: (card: DocketCard) => unknown;
}

/** A card on the board: its key, priority and age; the title (two lines); labels; where its run stands and whom it
 * waits on; the agent's mark. A running card has the live line along its foot. */
export function CardFace({ card, now, onOpen, onAssign }: { card: DocketCard; now: number } & CardHandlers) {
  const running = isRunning(card) && card.waits_on === '';
  return (
    <div {...stylex.props(styles.card, card.waits_on === 'you' && styles.cardYou, card.waits_on === 'stuck' && styles.cardStuck)}>
      <div {...stylex.props(styles.top)}>
        <PriorityMark priority={card.priority} />
        {card.linear_key && <span {...stylex.props(styles.key)}>{card.linear_key}</span>}
        {card.synced !== 'ok' && <SyncMark card={card} />}
        <span {...stylex.props(styles.grow)} />
        <span {...stylex.props(styles.age)} title="In this column">
          {ageIn(card, now)}
        </span>
      </div>
      <Pressable
        look={styles.open}
        onClick={() => {
          onOpen(card.id);
        }}
      >
        <span data-open={card.id}>{card.title}</span>
      </Pressable>
      {card.labels.length > 0 && (
        <div {...stylex.props(styles.chips)}>
          {card.labels.map((l) => (
            <Chip key={l}>{l}</Chip>
          ))}
        </div>
      )}
      <div {...stylex.props(styles.foot)}>
        <Waits card={card} />
        {card.waits_on !== 'you' && card.waits_on !== 'stuck' && <RunLine card={card} now={now} />}
        {card.pr && card.column === 'review' && <PrLine card={card} />}
        <span {...stylex.props(styles.grow)} />
        <AgentToggle card={card} onToggle={() => onAssign(card)} />
      </div>
      {running && <LiveLine />}
    </div>
  );
}

function SyncMark({ card }: { card: DocketCard }) {
  const pending = card.synced === 'pending';
  return (
    <span {...stylex.props(styles.status, pending ? styles.idle : styles.bad)} title={card.sync_note || undefined}>
      <Icon name={pending ? 'refresh' : 'alert'} size={12} />
      {pending ? 'syncing' : 'not synced'}
    </span>
  );
}

/** A card as one dense row of the list: priority, key, title, labels, status and age (the title over its status on a
 * phone). */
export function CardRow({ card, now, onOpen, onAssign }: { card: DocketCard; now: number } & CardHandlers) {
  const running = isRunning(card) && card.waits_on === '';
  return (
    <div {...stylex.props(styles.row)}>
      <span {...stylex.props(styles.rowPrio)}>
        <PriorityMark priority={card.priority} />
      </span>
      <span {...stylex.props(styles.key, styles.rowKey)}>{card.linear_key}</span>
      <Pressable
        look={[styles.open, styles.rowTitle]}
        onClick={() => {
          onOpen(card.id);
        }}
      >
        <span data-open={card.id}>{card.title}</span>
      </Pressable>
      <span {...stylex.props(styles.rowChips)}>
        {card.labels.map((l) => (
          <Chip key={l}>{l}</Chip>
        ))}
      </span>
      <span {...stylex.props(styles.rowFoot)}>
        <span {...stylex.props(styles.rowStatus)}>
          <Waits card={card} />
          {card.waits_on !== 'you' && card.waits_on !== 'stuck' && <RunLine card={card} now={now} />}
          {card.pr && <PrLine card={card} />}
          {card.synced !== 'ok' && <SyncMark card={card} />}
          {card.linear_key && <span {...stylex.props(styles.key, styles.rowPhoneKey)}>{card.linear_key}</span>}
        </span>
        <span {...stylex.props(styles.rowMeta)}>
          <span {...stylex.props(styles.age)}>{ageIn(card, now)}</span>
          <AgentToggle card={card} onToggle={() => onAssign(card)} />
        </span>
      </span>
      {running && <LiveLine />}
    </div>
  );
}

/** What a long press (or right-click) on a card offers: moving it without a drag, and its quick actions. */
export function cardMenu(
  card: DocketCard,
  names: Record<DocketColumnId, string>,
  act: { open: () => void; move: (column: DocketColumnId) => void; assign: () => void },
): MenuEntry[] {
  return [
    { label: 'Open', icon: 'arrow', onSelect: act.open },
    ...COLUMN_IDS.filter((c) => c !== card.column).map((c) => ({
      label: `Move to ${names[c]}`,
      icon: 'next',
      onSelect: () => {
        act.move(c);
      },
    })),
    { label: card.agent ? 'Take off the agent' : 'Assign to the agent', icon: 'bot', onSelect: act.assign },
  ];
}
