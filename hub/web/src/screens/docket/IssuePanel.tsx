import * as stylex from '@stylexjs/stylex';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useDocketInbox, useDocketIssue, type DocketAct } from '../../api/docket';
import type {
  DocketAsk,
  DocketBoard,
  DocketCard,
  DocketComment,
  DocketIssue,
  DocketMentionRun,
  DocketRelation,
  JobView,
} from '../../api/types';
import {
  bulkShown,
  findCard,
  historyLine,
  isClosedType,
  isRunning,
  myAgent,
  RELATION_KINDS,
  RELATION_LABEL,
  roleAtLeast,
  sec,
  stepOf,
  STEPS,
  type BulkValues,
} from '../../lib/docket';
import { toggleTask } from '../../lib/editing';
import { useFeedback } from '../../lib/feedback';
import { useWide } from '../../lib/useMedia';
import { useNow } from '../../lib/useNow';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button, LinkButton, Pressable } from '../../ui/Button';
import { ChipRow, Dock, FormatBar, FullSheet } from '../../ui/Composer';
import { Sheet } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { SubmitField, TextArea, TextInput } from '../../ui/inputs';
import { Markdown } from '../../ui/Markdown';
import { MoreMenu, PickMenu } from '../../ui/Menu';
import { LiveLine, PulseDot } from '../../ui/motion';
import { When } from '../../ui/When';
import { BulkPicker, type PickKind } from './Bulk';
import { PrLine, RunLine, Waits } from './CardFace';
import type { IssuePreset } from './CreateIssue';
import { Editor, FORMAT_KEYS, type EditorHandle } from './Editor';
import {
  AssigneePicker,
  DuePicker,
  EstimatePicker,
  Face,
  IssuePicker,
  LabelPicker,
  PriorityPicker,
  ProjectPicker,
  StatusMark,
  StatusPicker,
  type PickLook,
} from './pickers';

const styles = stylex.create({
  // the issue on the left, its properties in a rail on the right; one column on a phone
  layout: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1fr) 232px', [media.nav]: 'minmax(0, 1fr)' },
    alignContent: 'start',
    gap: space.xxl,
    alignItems: 'start',
    minWidth: 0,
    paddingBlockEnd: space.xxl,
  },
  main: { display: 'grid', gap: space.huge, minWidth: 0 },
  rail: {
    position: 'sticky',
    top: 0,
    display: 'grid',
    gap: space.xxs,
    paddingInlineStart: space.lg,
    borderInlineStartWidth: 1,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.line,
  },
  railRow: { display: 'grid', gridTemplateColumns: '68px minmax(0, 1fr)', alignItems: 'center', gap: space.xs, minWidth: 0 },
  railLabel: { fontSize: text.xs, color: colors.faint },
  head: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0, color: colors.muted, fontSize: text.sm },
  parentLink: {
    appearance: 'none',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: { default: colors.muted, ':hover': colors.fg },
    fontFamily: font.mono,
    fontSize: text.sm,
    cursor: 'pointer',
    textDecoration: 'underline',
    textUnderlineOffset: 2,
    minHeight: 32,
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  grow: { flexGrow: 1, minWidth: 0 },
  title: {
    width: '100%',
    minWidth: 0,
    margin: 0,
    padding: space.xs,
    marginInline: `calc(-1 * ${space.xs})`,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: 'transparent', ':hover': colors.line, ':focus': colors.accent },
    borderRadius: radius.md,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: font.display,
    fontSize: text.xxl,
    fontWeight: 650,
    lineHeight: 1.25,
    resize: 'none',
    // as tall as the title, not the textarea's two rows
    fieldSizing: 'content',
    outline: 'none',
  },
  // a viewer's title: the same words, not a field
  titleText: {
    margin: 0,
    fontFamily: font.display,
    fontSize: text.xxl,
    fontWeight: 650,
    lineHeight: 1.25,
    overflowWrap: 'anywhere',
  },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  section: { display: 'grid', gap: space.sm, minWidth: 0 },
  // a part's head, as the hub's sections name theirs
  label: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    minHeight: 30,
    margin: 0,
    fontSize: text.body,
    fontWeight: 600,
    color: colors.fg,
  },
  count: { fontSize: text.sm, fontWeight: 400, color: colors.faint, fontVariantNumeric: 'tabular-nums' },
  prose: { minWidth: 0, fontSize: text.body, overflowWrap: 'anywhere', cursor: 'text' },
  proseStill: { cursor: 'auto' },
  addDescription: {
    appearance: 'none',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.faint,
    fontFamily: 'inherit',
    fontSize: text.body,
    textAlign: 'start',
    cursor: 'text',
    minHeight: 32,
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  // a decision waits in place, framed in amber
  ask: {
    display: 'grid',
    gap: space.md,
    padding: space.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.warnLine,
    backgroundColor: colors.panel,
  },
  askHead: { display: 'flex', alignItems: 'center', gap: space.xs, fontSize: text.sm, fontWeight: 600, color: colors.warn },
  askText: { margin: 0, fontSize: text.md, overflowWrap: 'anywhere' },
  box: {
    display: 'grid',
    gap: space.md,
    padding: space.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    minWidth: 0,
  },
  steps: {
    display: 'grid',
    gridTemplateColumns: 'repeat(5, minmax(0, 1fr))',
    gap: space.xxs,
    margin: 0,
    padding: 0,
    listStyle: 'none',
  },
  step: { display: 'grid', gap: space.xxs, fontSize: text.xs, color: colors.faint, minWidth: 0 },
  stepBar: { height: 4, borderRadius: 2, backgroundColor: colors.line },
  stepDone: { backgroundColor: colors.ok },
  stepNow: { backgroundColor: colors.info },
  stepWaits: { backgroundColor: colors.warn },
  stepFailed: { backgroundColor: colors.bad },
  stepLabelNow: { color: colors.fg, fontWeight: 600 },
  live: {
    position: 'relative',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.sm,
    paddingBlockEnd: space.xs,
    fontSize: text.sm,
  },
  note: { margin: 0, fontSize: text.sm, color: colors.muted, overflowWrap: 'anywhere' },
  bad: { color: colors.bad },
  // a call about the issue that waits on another try or ran out of them
  job: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.sm,
    paddingBlock: space.sm,
    paddingInline: space.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    fontSize: text.sm,
    minWidth: 0,
  },
  jobFailed: { borderColor: colors.badLine },
  jobText: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere' },
  // a list of issues (sub-issues, relations): one line each
  issues: { display: 'grid', margin: 0, padding: 0, listStyle: 'none', minWidth: 0 },
  issue: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    minWidth: 0,
    minHeight: { default: 34, [media.coarse]: 44 },
    paddingInline: space.xs,
    borderRadius: radius.md,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
  },
  issueOpen: {
    appearance: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    flexGrow: 1,
    minWidth: 0,
    minHeight: 'inherit',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: 'inherit',
    fontSize: text.md,
    textAlign: 'start',
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  issueTitle: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  issueKey: { flexShrink: 0, fontFamily: font.mono, fontSize: text.xs, color: colors.faint },
  closed: { color: colors.muted, textDecoration: 'line-through' },
  progress: { width: 56, height: 4, borderRadius: 2, backgroundColor: colors.line, overflow: 'hidden' },
  progressFill: (pct: number) => ({ width: `${pct}%`, height: '100%', backgroundColor: colors.ok }),
  // the activity: history lines and comment threads, oldest first, the composer at its foot
  timeline: { display: 'grid', gap: space.lg, margin: 0, padding: 0, listStyle: 'none', minWidth: 0 },
  event: { display: 'flex', alignItems: 'flex-start', gap: space.sm, fontSize: text.sm, color: colors.muted, minWidth: 0 },
  eventIcon: { display: 'flex', color: colors.faint, paddingBlockStart: 2, flexShrink: 0, width: 20, justifyContent: 'center' },
  eventText: { minWidth: 0, overflowWrap: 'anywhere' },
  thread: {
    display: 'grid',
    minWidth: 0,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
    overflow: 'clip',
  },
  replies: {
    display: 'grid',
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    backgroundColor: colors.sunk,
    paddingInlineStart: space.xl,
  },
  comment: { display: 'grid', gap: space.xs, padding: space.lg, minWidth: 0 },
  commentHead: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.sm,
    rowGap: space.xxs,
    minWidth: 0,
    fontSize: text.sm,
  },
  who: { fontWeight: 600, color: colors.fg },
  mark: { fontSize: text.xs, color: colors.faint },
  // a phone's comment head keeps to one line: who, when and its buttons
  wideOnly: { display: { default: 'inline', [media.phone]: 'none' } },
  body: { fontSize: text.body, minWidth: 0, overflowWrap: 'anywhere' },
  gone: { fontStyle: 'italic', color: colors.faint, fontSize: text.sm },
  reactions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.xxs },
  reaction: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    minHeight: { default: 26, [media.coarse]: 34 },
    paddingInline: space.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: colors.line, ':hover': colors.line2 },
    backgroundColor: colors.panel,
    color: colors.muted,
    fontFamily: 'inherit',
    fontSize: text.sm,
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  reactionMine: { borderColor: colors.accentLine, backgroundColor: colors.accentSoft, color: colors.fg },
  replyBox: { padding: space.md, borderTopWidth: 1, borderTopStyle: 'solid', borderTopColor: colors.line },
  run: {
    position: 'relative',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.sm,
    padding: space.lg,
    fontSize: text.sm,
    color: colors.muted,
  },
  actions: { display: 'flex', flexWrap: 'wrap', gap: space.sm },
  composer: { display: 'flex', alignItems: 'flex-end', gap: space.sm, minWidth: 0 },
  noHead: { display: 'none' },
});

const ASK: Record<DocketAsk['kind'], { title: string; yes: string; no: string }> = {
  plan: { title: 'The plan waits for your OK', yes: 'Approve the plan', no: 'Not this plan' },
  merge: { title: 'Ready to merge', yes: 'Merge', no: 'Not yet' },
  start: { title: 'Start it?', yes: 'Start', no: 'Not now' },
  stop: { title: 'Stop the run?', yes: 'Stop it', no: 'Keep going' },
  question: { title: 'A question for you', yes: 'Answer', no: 'Skip' },
};

export interface PanelHandlers {
  act: DocketAct;
  onMove: (id: string, status: string, before: string | null) => unknown;
  onOpen: (id: string) => void;
  onCreate: (preset: IssuePreset) => void;
  onClose: () => void;
}

/** An issue whole, as Linear lays one out: a panel at the right on a desktop (its properties in a rail), a sheet on a
 * phone (its properties a row of chips). Its title and description to edit in place, any decision waiting on you,
 * the agent's run, its sub-issues and relations, and one activity of comments and history with a composer. `issue`
 * is its id or identifier (the address's). A viewer reads it all and comments; the rest stays still. */
export function IssuePanel({ d, issue, side, ...h }: { d: DocketBoard; issue: string | null; side: boolean } & PanelHandlers) {
  const whole = useDocketIssue(issue);
  // the board's copy first (it moves at once), then the issue's own read
  const card = findCard(d.issues, issue) ?? whole.data?.issue;
  // a phone's issue is a page of its own, as in Linear's app: back, its identifier, its other actions
  if (!side)
    return (
      <FullSheet
        open={issue !== null}
        onClose={h.onClose}
        label={card ? card.identifier : 'Issue'}
        close={{ label: 'Back', icon: 'back' }}
        initialFocus="content"
        action={card && <IssueMenu card={card} whole={whole.data} act={h.act} />}
      >
        {card && issue !== null && <Body key={card.id} issueRef={issue} card={card} d={d} whole={whole.data} {...h} />}
      </FullSheet>
    );
  return (
    <Sheet
      open={issue !== null}
      onOpenChange={(o) => {
        if (!o) h.onClose();
      }}
      label={card ? card.identifier : 'Issue'}
      side="wide"
    >
      {card && issue !== null && <Body key={card.id} issueRef={issue} card={card} d={d} whole={whole.data} {...h} />}
    </Sheet>
  );
}

const linkTo = (card: DocketCard) => `${window.location.origin}/docket/${card.identifier}`;

function useCopyLink(card: DocketCard) {
  const { toast } = useFeedback();
  return async () => {
    try {
      await navigator.clipboard.writeText(linkTo(card));
      toast(`Copied the link to ${card.identifier}.`);
    } catch {
      toast('The browser kept the clipboard closed.', true);
    }
  };
}

/** Following an issue: its comments and changes come to the viewer's inbox. */
const subscribeEntry = (card: DocketCard, whole: DocketIssue | undefined, act: DocketAct) =>
  whole
    ? [
        {
          label: whole.issue.subscribed ? 'Unsubscribe' : 'Subscribe',
          icon: 'bell',
          onSelect: () => act('subscribe', { issue: card.id, on: !whole.issue.subscribed }),
        },
      ]
    : [];

/** The phone's ⋯ on an issue: its link, following it, and Linear's copy. */
function IssueMenu({ card, whole, act }: { card: DocketCard; whole: DocketIssue | undefined; act: DocketAct }) {
  const copy = useCopyLink(card);
  const linear = card.linear.url;
  return (
    <MoreMenu
      label={`More for ${card.identifier}`}
      round
      entries={[
        { label: 'Copy link', icon: 'link', onSelect: copy },
        ...subscribeEntry(card, whole, act),
        ...(linear ? [{ label: 'Open in Linear', icon: 'ext', onSelect: () => window.open(linear, '_blank', 'noopener') }] : []),
      ]}
    />
  );
}

const PANEL_KEYS: Partial<Record<string, PickKind>> = { s: 'status', p: 'priority', a: 'assignee', l: 'labels' };

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));

function Body({
  issueRef,
  card,
  d,
  whole,
  ...h
}: { issueRef: string; card: DocketCard; d: DocketBoard; whole: DocketIssue | undefined } & PanelHandlers) {
  const wide = useWide();
  const copy = useCopyLink(card);
  const canEdit = roleAtLeast(d.board.role, 'member');
  const [editing, setEditing] = useState(false);
  const { act } = h;
  const edit = (values: Record<string, unknown>) =>
    act(
      'edit-issue',
      { issue: card.id, ...values },
      { shown: (x) => ({ ...x, issues: x.issues.map((c) => (c.id === card.id ? { ...c, ...values } : c)) }), quiet: true },
    );
  // opening an issue reads its mentions, replies and asks
  const unread = useDocketInbox().data?.items.some((n) => n.issue === card.identifier && !n.read) ?? false;
  useEffect(() => {
    if (unread) void act('read-inbox', { issue: card.id }, { quiet: true });
  }, [unread, card.id, act]);
  const readOnly = !canEdit;
  const properties = (look: PickLook): [string, ReactNode][] => [
    [
      'Status',
      <StatusPicker
        key="s"
        d={d}
        look={look}
        readOnly={readOnly}
        value={card.status}
        onChange={(s) => s !== card.status && h.onMove(card.id, s, null)}
      />,
    ],
    [
      'Priority',
      <PriorityPicker
        key="p"
        look={look}
        readOnly={readOnly}
        value={card.priority}
        onChange={(priority) => edit({ priority })}
      />,
    ],
    [
      'Assignee',
      <AssigneePicker
        key="a"
        d={d}
        look={look}
        readOnly={readOnly}
        value={card.assignee}
        onChange={(assignee) => edit({ assignee })}
      />,
    ],
    [
      'Labels',
      <LabelPicker key="l" d={d} look={look} readOnly={readOnly} value={card.labels} onChange={(labels) => edit({ labels })} />,
    ],
    ...(d.scale.length
      ? [
          [
            'Estimate',
            <EstimatePicker
              key="e"
              d={d}
              look={look}
              readOnly={readOnly}
              value={card.estimate}
              onChange={(estimate) => edit({ estimate })}
            />,
          ] as [string, ReactNode],
        ]
      : []),
    ['Due', <DuePicker key="due" look={look} readOnly={readOnly} value={card.due} onChange={(due) => edit({ due })} />],
    [
      'Parent',
      <IssuePicker
        key="parent"
        d={d}
        look={look}
        readOnly={readOnly}
        label="Parent issue"
        value={card.parent}
        onChange={(parent) => edit({ parent })}
        exclude={[card.id, ...(whole?.children ?? [])]}
        none="No parent"
      />,
    ],
  ];
  // S, P, A and L change this issue, as on the board
  const [keyed, setKeyed] = useState<PickKind | null>(null);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || !canEdit) return;
    const kind = PANEL_KEYS[e.key];
    if (e.key === 'e') {
      e.preventDefault();
      setEditing(true);
    } else if (kind) {
      e.preventDefault();
      setKeyed(kind);
    }
  };
  const change = (values: BulkValues) =>
    act(
      'bulk',
      { issues: [card.id], values },
      { shown: (x) => ({ ...x, issues: bulkShown(x.issues, [card.id], values, Date.now()) }), quiet: true },
    );
  const status = d.statuses.find((s) => s.id === card.status);
  return (
    <>
      {/* e edits the description from anywhere in the panel, as in Linear */}
      {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions */}
      <div {...stylex.props(styles.layout)} onKeyDown={onKeyDown}>
        <div {...stylex.props(styles.main)}>
          {/* a phone's status is its first chip: the line is left to a parent */}
          <div {...stylex.props(styles.head, !wide && !card.parent && styles.noHead)}>
            {wide && <StatusMark status={status} />}
            {wide && <span>{status?.name}</span>}
            {card.parent && (
              <Pressable
                look={styles.parentLink}
                onClick={() => {
                  h.onOpen(card.parent);
                }}
              >
                in {d.issues.find((c) => c.id === card.parent)?.identifier ?? 'its parent'}
              </Pressable>
            )}
            <span {...stylex.props(styles.grow)} />
            {wide && (
              <>
                {whole && (
                  <Button
                    label={whole.issue.subscribed ? 'Unsubscribe' : 'Subscribe'}
                    icon="bell"
                    iconOnly
                    variant={whole.issue.subscribed ? 'primary' : 'quiet'}
                    small
                    onClick={() => act('subscribe', { issue: card.id, on: !whole.issue.subscribed })}
                  />
                )}
                <Button label="Copy link" icon="link" iconOnly variant="quiet" small onClick={copy} />
                {card.linear.url && (
                  <LinkButton to={card.linear.url} label="Open in Linear" icon="ext" iconOnly variant="quiet" small />
                )}
                <Button label="Close" icon="x" iconOnly variant="quiet" small onClick={h.onClose} />
              </>
            )}
          </div>
          {canEdit ? (
            <TitleField key={card.title} title={card.title} onSave={(title) => edit({ title })} />
          ) : (
            <h2 {...stylex.props(styles.titleText)}>{card.title}</h2>
          )}
          {!wide && (
            <ChipRow label="Properties" wrap>
              {properties('chip').map(([, picker]) => picker)}
            </ChipRow>
          )}
          {whole && (
            <Description
              d={d}
              body={whole.issue.body}
              canEdit={canEdit}
              editing={editing}
              setEditing={setEditing}
              onSave={(body) => edit({ body })}
            />
          )}
          <Jobs card={card} d={d} jobs={whole?.jobs} act={act} />
          {card.ask && <Decision card={card} d={d} act={act} />}
          {(d.board.pipeline.on || card.stage) && <Pipeline card={card} d={d} canEdit={canEdit} {...h} />}
          <SubIssues card={card} d={d} canEdit={canEdit} ids={whole?.children ?? []} {...h} />
          <Relations card={card} d={d} canEdit={canEdit} relations={whole?.relations ?? []} {...h} />
          <Activity issueRef={issueRef} card={card} d={d} whole={whole} act={act} composer={wide} />
          {canEdit && (
            <BulkPicker
              d={d}
              kind={keyed}
              cards={[card]}
              onChange={change}
              onClose={(kind) => {
                setKeyed((k) => (k === kind ? null : k));
              }}
              onOpen={setKeyed}
              onArchive={() => undefined}
            />
          )}
        </div>
        {wide && (
          <aside {...stylex.props(styles.rail)} aria-label="Properties">
            {properties('row').map(([name, picker]) => (
              <div key={name} {...stylex.props(styles.railRow)}>
                <span {...stylex.props(styles.railLabel)}>{name}</span>
                {picker}
              </div>
            ))}
            {d.projects.length > 0 && (
              <div {...stylex.props(styles.railRow)}>
                <span {...stylex.props(styles.railLabel)}>Project</span>
                <ProjectPicker
                  d={d}
                  look="row"
                  readOnly={!canEdit}
                  value={card.project}
                  onChange={(project) => edit({ project })}
                />
              </div>
            )}
          </aside>
        )}
      </div>
      {/* a phone's composer waits on the foot of the page, and rides the keyboard */}
      {!wide && (
        <Dock label="Comment">
          <CommentBox issueRef={issueRef} card={card} d={d} whole={whole} act={act} />
        </Dock>
      )}
    </>
  );
}

/** The title, edited in place: saved when it loses focus or on Enter. */
function TitleField({ title, onSave }: { title: string; onSave: (title: string) => unknown }) {
  const [value, setValue] = useState(title);
  const save = () => {
    const next = value.trim();
    if (next && next !== title) void onSave(next);
    else setValue(title);
  };
  return (
    <TextArea
      value={value}
      onChange={setValue}
      label="Title"
      look={styles.title}
      spellCheck
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
      onBlur={save}
    />
  );
}

/** The description: rendered, its task boxes tickable; a click (or E) edits it, saved when the editor is left or on
 * Cmd+Enter, Escape drops the change. A viewer only reads it. */
function Description({
  d,
  body,
  canEdit,
  editing,
  setEditing,
  onSave,
}: {
  d: DocketBoard;
  body: string;
  canEdit: boolean;
  editing: boolean;
  setEditing: (on: boolean) => void;
  onSave: (body: string) => unknown;
}) {
  const [value, setValue] = useState(body);
  const [was, setWas] = useState(editing);
  if (editing !== was) {
    setWas(editing);
    if (editing) setValue(body);
  }
  const save = () => {
    if (value !== body) void onSave(value);
    setEditing(false);
  };
  if (!canEdit)
    return body.trim() ? (
      <section {...stylex.props(styles.section)} aria-label="Description">
        <div {...stylex.props(styles.prose, styles.proseStill)}>
          <Markdown text={body} />
        </div>
      </section>
    ) : null;
  if (editing)
    return (
      <section {...stylex.props(styles.section)} aria-label="Description">
        <Editor
          d={d}
          value={value}
          onChange={setValue}
          label="Description"
          placeholder="What it is, and what done looks like"
          hint="Saved when you leave it · Esc drops the change"
          size="doc"
          focusOnMount
          onSubmit={save}
          onCancel={() => {
            setEditing(false);
          }}
          onBlur={save}
        />
      </section>
    );
  return (
    <section {...stylex.props(styles.section)} aria-label="Description">
      {body.trim() ? (
        // a click on the words edits them; a link or a task box keeps its own click
        // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
        <div
          {...stylex.props(styles.prose)}
          onClick={(e) => {
            if (!(e.target as HTMLElement).closest('a, input, button')) setEditing(true);
          }}
        >
          <Markdown text={body} onToggleTask={(n) => onSave(toggleTask(body, n))} />
        </div>
      ) : (
        <Pressable
          look={styles.addDescription}
          onClick={() => {
            setEditing(true);
          }}
        >
          Add a description…
        </Pressable>
      )}
      {body.trim() && (
        <div>
          <Button
            label="Edit the description"
            icon="edit"
            variant="quiet"
            small
            hint="E"
            onClick={() => {
              setEditing(true);
            }}
          />
        </div>
      )}
    </section>
  );
}

/** The calls about this issue that wait on another try or ran out of them, each with its reason; a failed one can be
 * sent again (Docket says who may). */
function Jobs({ card, d, jobs, act }: { card: DocketCard; d: DocketBoard; jobs: JobView[] | undefined; act: DocketAct }) {
  const now = useNow(5000);
  const list = (jobs ?? d.jobs.filter((j) => j.issue === card.id).map((j) => j.job)).filter(
    (j) => j.state === 'retrying' || j.state === 'failed',
  );
  if (!list.length) return null;
  return (
    <section {...stylex.props(styles.section)} aria-label="Calls that did not go through">
      {list.map((j) => {
        const failed = j.state === 'failed';
        const next = j.nextTryAt ? Math.max(0, Math.round(sec(j.nextTryAt) - now)) : null;
        return (
          <div key={`${j.queue}/${j.id}`} {...stylex.props(styles.job, failed && styles.jobFailed)}>
            <Icon name={failed ? 'alert' : 'refresh'} size={15} />
            <span {...stylex.props(styles.jobText)}>
              <strong>{failed ? `${j.title} failed` : `Retrying: ${j.title}`}</strong>
              {failed
                ? j.failedReason
                  ? ` · ${j.failedReason}`
                  : ''
                : ` · try ${j.attempt + 1} of ${j.attempts}${next !== null ? `, in ${next} s` : ''}`}
            </span>
            {failed && (
              <Button label="Retry" icon="refresh" small onClick={() => act('retry-job', { issue: card.id, job: j.id })} />
            )}
          </div>
        );
      })}
    </section>
  );
}

/** What the card waits on its agent's owner for, decided right here by them (anyone else sees whom it waits on). A
 * merge's yes can be taken back for 6 seconds. */
function Decision({ card, d, act }: { card: DocketCard; d: DocketBoard; act: DocketAct }) {
  const a = card.ask;
  const now = useNow(1000);
  const { undoable } = useFeedback();
  const [changing, setChanging] = useState(false);
  if (!a) return null;
  const words = ASK[a.kind];
  const mine = a.to === d.me.email;
  // a merge's yes says itself in the Undo toast
  const decide = (yes: boolean, text = '') => act('decide', { issue: card.id, yes, text }, { quiet: a.kind === 'merge' && yes });
  const undo = async () =>
    (await act('undo', { issue: card.id }, { quiet: true, rethrow: true }))?.message ?? 'Undone: nothing was merged.';
  const merging = a.kind === 'merge' && sec(a.mergeAt) > now;
  const owner = d.members.find((m) => m.email === a.to)?.name ?? a.to;
  return (
    <section {...stylex.props(styles.ask)} aria-label={mine ? 'Needs you' : `Waits on ${owner}`}>
      <div {...stylex.props(styles.askHead)}>
        <Icon name="alert" size={15} />
        {mine ? `Needs you · ${words.title}` : `Waits on ${owner} · ${words.title}`}
      </div>
      {/* a plan comes as Markdown: its steps a list */}
      {a.text && (
        <div {...stylex.props(styles.askText)}>
          <Markdown text={a.text} />
        </div>
      )}
      {!mine ? null : merging ? (
        <div {...stylex.props(styles.row)}>
          <span {...stylex.props(styles.note)}>Merging in {Math.max(1, Math.ceil(sec(a.mergeAt) - now))} s</span>
          <Button label="Undo" small onClick={() => act('undo', { issue: card.id })} />
        </div>
      ) : a.kind === 'question' ? (
        <SubmitField
          placeholder="Your answer"
          button="Answer"
          onSubmit={async (text) => {
            if (text.trim()) await decide(true, text.trim());
          }}
        />
      ) : (
        <div {...stylex.props(styles.row)}>
          <Button
            label={words.yes}
            variant="primary"
            small
            onClick={async () => {
              const r = await decide(true);
              if (r && a.kind === 'merge')
                undoable(`Merging ${card.pr ? `#${card.pr.number}` : card.title}`, Date.now() + 6000, undo, 'Merges in');
            }}
          />
          <Button label={words.no} small variant={a.kind === 'plan' ? 'danger' : 'default'} onClick={() => decide(false)} />
          {a.kind === 'plan' && !changing && (
            <Button
              label="Change it…"
              variant="quiet"
              small
              onClick={() => {
                setChanging(true);
              }}
            />
          )}
        </div>
      )}
      {mine && changing && (
        <SubmitField
          placeholder="What to do differently"
          button="Send"
          onSubmit={async (text) => {
            if (text.trim() && (await decide(false, text.trim()))) setChanging(false);
          }}
        />
      )}
    </section>
  );
}

/** The agent's work on it: Plan → Work → PR → Review → Merge (the step it is on in its colour: steel running, amber
 * waiting on its owner, coral failed), the pull request, and Start and Stop for the agent's owner. Merges run as the
 * owner, after their OK. */
function Pipeline({ card, d, canEdit, act, onClose }: { card: DocketCard; d: DocketBoard; canEdit: boolean } & PanelHandlers) {
  const now = useNow(30_000);
  const { confirm } = useFeedback();
  const running = isRunning(card);
  const step = stepOf(card);
  const closed = isClosedType(d.statuses.find((s) => s.id === card.status)?.type ?? 'backlog');
  const agent = card.assignee?.kind === 'agent' ? card.assignee.agent : '';
  const owns = !!agent && d.me.agents.includes(agent);
  const mine = myAgent(d);
  const archive = async () => {
    const ok = await confirm(
      `Archive “${card.title}”? It leaves the board${card.linear.key ? '; in Linear it is canceled, never deleted' : ''}.`,
      { action: 'Archive', danger: true },
    );
    if (ok && (await act('archive-issue', { issue: card.id }))) onClose();
  };
  const idle = agent
    ? owns
      ? d.board.pipeline.start === 'ask'
        ? 'Your agent asks you before it starts.'
        : 'Your agent picks it up from Ready.'
      : `${card.assigneeName || agent} picks it up from Ready, once its owner says so.`
    : 'Not assigned to an agent.';
  return (
    <section {...stylex.props(styles.box)} aria-label="The agent's run">
      <h3 {...stylex.props(styles.label)}>
        <Icon name="bot" size={14} />
        Agent
      </h3>
      <ol {...stylex.props(styles.steps)} aria-label="Progress">
        {STEPS.map((s, i) => {
          const here = i === step;
          const look =
            here && card.waitsOn === 'you'
              ? styles.stepWaits
              : here && (card.stage === 'failed' || card.waitsOn === 'stuck')
                ? styles.stepFailed
                : here
                  ? styles.stepNow
                  : i < step
                    ? styles.stepDone
                    : null;
          return (
            <li key={s} {...stylex.props(styles.step)} aria-current={here ? 'step' : undefined}>
              <span {...stylex.props(styles.stepBar, look)} />
              <span {...stylex.props(here && styles.stepLabelNow)}>{s}</span>
            </li>
          );
        })}
      </ol>
      <div {...stylex.props(styles.live)}>
        {!card.ask && <Waits card={card} />}
        {card.stage ? <RunLine card={card} now={now} /> : <span {...stylex.props(styles.note)}>{idle}</span>}
        {running && card.waitsOn === '' && <LiveLine />}
      </div>
      {card.note && <p {...stylex.props(styles.note)}>{card.note}</p>}
      {card.pr && (
        <div {...stylex.props(styles.row)}>
          <PrLine card={card} />
          <span {...stylex.props(styles.note)}>{card.pr.repo}</span>
          <LinkButton to={card.pr.url} label={`Open #${card.pr.number}`} icon="github" small />
        </div>
      )}
      {card.linear.synced === 'error' && <p {...stylex.props(styles.note, styles.bad)}>Not synced with Linear.</p>}
      {canEdit && (
        <div {...stylex.props(styles.actions)}>
          {!agent && mine && (
            <Button
              label={`Assign to ${mine}`}
              icon="bot"
              small
              variant="primary"
              onClick={() => act('edit-issue', { issue: card.id, assignee: { kind: 'agent', agent: mine } })}
            />
          )}
          {/* a start it already asks for is answered in Needs you */}
          {owns && !running && !closed && d.board.pipeline.on && card.ask?.kind !== 'start' && (
            <Button label="Start now" icon="power" small onClick={() => act('start', { issue: card.id })} />
          )}
          {owns && running && <Button label="Stop" icon="x" small onClick={() => act('stop', { issue: card.id })} />}
          {card.linear.url && <LinkButton to={card.linear.url} label="Open in Linear" icon="ext" small />}
          <Button label="Archive" icon="trash" small variant="danger" onClick={archive} />
        </div>
      )}
    </section>
  );
}

function IssueLine({
  d,
  c,
  onOpen,
  children,
}: {
  d: DocketBoard;
  c: DocketCard;
  onOpen: (id: string) => void;
  children?: ReactNode;
}) {
  const status = d.statuses.find((s) => s.id === c.status);
  return (
    <li {...stylex.props(styles.issue)}>
      <Pressable
        look={styles.issueOpen}
        onClick={() => {
          onOpen(c.id);
        }}
      >
        <StatusMark status={status} />
        <span {...stylex.props(styles.issueKey)}>{c.identifier}</span>
        <span {...stylex.props(styles.issueTitle, isClosedType(status?.type ?? 'backlog') && styles.closed)}>{c.title}</span>
      </Pressable>
      {children}
    </li>
  );
}

/** Its sub-issues with how many are done, and a line to add one (More… opens the whole dialog). */
function SubIssues({
  card,
  d,
  canEdit,
  ids,
  act,
  onOpen,
  onCreate,
}: { card: DocketCard; d: DocketBoard; canEdit: boolean; ids: string[] } & PanelHandlers) {
  const wide = useWide();
  const [title, setTitle] = useState('');
  const kids = ids.map((id) => d.issues.find((c) => c.id === id)).filter((c): c is DocketCard => !!c);
  const done = kids.filter((k) => isClosedType(d.statuses.find((s) => s.id === k.status)?.type ?? 'backlog')).length;
  const statusFor = isClosedType(d.statuses.find((s) => s.id === card.status)?.type ?? 'backlog') ? undefined : card.status;
  if (!canEdit && !kids.length) return null;
  const add = async () => {
    if (!title.trim()) return;
    const r = await act(
      'create-issue',
      { board: d.board.id, title: title.trim(), parent: card.id, ...(statusFor ? { status: statusFor } : {}) },
      { quiet: true },
    );
    if (r) setTitle('');
  };
  return (
    <section {...stylex.props(styles.section)} aria-label="Sub-issues">
      <h3 {...stylex.props(styles.label)}>
        Sub-issues
        {kids.length > 0 && (
          <>
            <span {...stylex.props(styles.count)}>
              {done}/{kids.length}
            </span>
            <span {...stylex.props(styles.progress)} aria-hidden>
              <span {...stylex.props(styles.progressFill((100 * done) / kids.length))} />
            </span>
          </>
        )}
      </h3>
      {kids.length > 0 && (
        <ul {...stylex.props(styles.issues)}>
          {kids.map((k) => (
            <IssueLine key={k.id} d={d} c={k} onOpen={onOpen} />
          ))}
        </ul>
      )}
      {canEdit &&
        (wide ? (
          <div {...stylex.props(styles.row)}>
            <TextInput value={title} onChange={setTitle} label="New sub-issue" placeholder="Add a sub-issue…" onEnter={add} />
            <Button
              label="More…"
              variant="quiet"
              small
              hint="Write it whole in the new-issue dialog"
              onClick={() => {
                onCreate({ parent: card.id, title: title.trim(), status: statusFor });
                setTitle('');
              }}
            />
          </div>
        ) : (
          <div>
            <Button
              label="Add sub-issue"
              icon="plus"
              variant="quiet"
              small
              onClick={() => {
                onCreate({ parent: card.id, status: statusFor });
              }}
            />
          </div>
        ))}
    </section>
  );
}

/** Blocks, blocked by, related, duplicates: each a line that opens the other issue, with a way to remove it; Add
 * relation asks for the kind, then the issue. */
function Relations({
  card,
  d,
  canEdit,
  relations,
  act,
  onOpen,
}: { card: DocketCard; d: DocketBoard; canEdit: boolean; relations: DocketRelation[] } & PanelHandlers) {
  const [kind, setKind] = useState<(typeof RELATION_KINDS)[number] | null>(null);
  const shown = relations
    .map((r) => ({ r, c: d.issues.find((x) => x.id === r.issue) }))
    .filter((x): x is { r: DocketRelation; c: DocketCard } => !!x.c);
  if (!canEdit && !shown.length) return null;
  const relate = async (to: string) => {
    if (kind && to) await act('relate', { issue: card.id, type: kind, to });
    setKind(null);
  };
  return (
    <section {...stylex.props(styles.section)} aria-label="Relations">
      <div {...stylex.props(styles.row)}>
        <h3 {...stylex.props(styles.label)}>Relations</h3>
        <span {...stylex.props(styles.grow)} />
        {canEdit && (
          <PickMenu
            label="Add relation"
            icon="plus"
            value=""
            options={RELATION_KINDS.map((k) => ({ value: k, label: `${RELATION_LABEL[k]}…` }))}
            onChange={(k) => {
              if (k) setKind(k);
            }}
          />
        )}
      </div>
      {shown.length > 0 && (
        <ul {...stylex.props(styles.issues)}>
          {shown.map(({ r, c }) => (
            <IssueLine key={r.id} d={d} c={c} onOpen={onOpen}>
              <span {...stylex.props(styles.mark)}>{RELATION_LABEL[r.type]}</span>
              {canEdit && (
                <Button
                  label={`Remove: ${RELATION_LABEL[r.type].toLowerCase()} ${c.identifier}`}
                  icon="x"
                  iconOnly
                  variant="quiet"
                  small
                  onClick={() => act('unrelate', { issue: card.id, relation: r.id })}
                />
              )}
            </IssueLine>
          ))}
        </ul>
      )}
      {canEdit && (
        <IssuePicker
          d={d}
          look="none"
          label={kind ? `${RELATION_LABEL[kind]}…` : 'Relation'}
          value=""
          exclude={[card.id]}
          onChange={(to) => relate(to)}
          open={kind !== null}
          onOpenChange={(o) => {
            if (!o) setKind(null);
          }}
        />
      )}
    </section>
  );
}

type Entry =
  | { at: number; kind: 'log'; key: string; icon: string; text: string }
  | { at: number; kind: 'thread'; key: string; root: DocketComment; replies: DocketComment[]; runs: DocketMentionRun[] };

/** The history and the comment threads in one timeline, oldest first (a thread at its first comment's time). A
 * companion asked in a thread shows there until its answer comes. */
function timeline(whole: DocketIssue, d: DocketBoard): Entry[] {
  const issue = (ref: string) => d.issues.find((c) => c.id === ref || c.identifier === ref)?.identifier ?? 'another issue';
  const out: Entry[] = [];
  whole.history.forEach((e, i) => {
    const line = historyLine(e, issue, d.me.name);
    if (line) out.push({ at: e.at, kind: 'log', key: `log-${i}`, ...line });
  });
  const rootOf = new Map(whole.comments.map((c) => [c.id, c.parent || c.id]));
  for (const root of whole.comments.filter((c) => !c.parent))
    out.push({
      at: root.created,
      kind: 'thread',
      key: root.id,
      root,
      replies: whole.comments.filter((c) => c.parent === root.id).sort((a, b) => a.created - b.created),
      runs: whole.mentions.filter((r) => r.state !== 'answered' && rootOf.get(r.comment) === root.id),
    });
  return out.sort((a, b) => a.at - b.at);
}

/** Comments go up at once and come back with Docket's copy; a refused one is put back in the composer. */
function useComments(act: DocketAct, issueRef: string, card: DocketCard, d: DocketBoard) {
  const { toast } = useFeedback();
  const send = async (body: string, parent = '') => {
    const c: DocketComment = {
      id: crypto.randomUUID(),
      parent,
      body: body.trim(),
      author: { kind: 'person', email: d.me.email },
      authorName: d.me.name,
      created: Date.now(),
      edited: 0,
      deleted: false,
      reactions: [],
      mentions: [],
      linear: false,
    };
    const reply = await act(
      'comment',
      { issue: card.id, body: c.body, id: c.id, ...(parent ? { parent } : {}) },
      { issue: { ref: issueRef, shown: (i) => ({ ...i, comments: [...i.comments, c] }) }, quiet: true },
    );
    if (reply?.message.startsWith('Asked')) toast(reply.message);
    return !!reply;
  };
  const patch = (id: string, change: (c: DocketComment) => DocketComment) => ({
    ref: issueRef,
    shown: (i: DocketIssue) => ({ ...i, comments: i.comments.map((c) => (c.id === id ? change(c) : c)) }),
  });
  return { send, patch };
}

interface ActivityProps {
  issueRef: string;
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  act: DocketAct;
}

/** A new comment: Cmd+Enter or Comment sends it; on a phone it sits in the page's Dock, its formatting keys over it. */
function CommentBox({ issueRef, card, d, act }: ActivityProps) {
  const wide = useWide();
  const [draft, setDraft] = useState('');
  const editor = useRef<EditorHandle>(null);
  const comments = useComments(act, issueRef, card, d);
  const send = async () => {
    const body = draft;
    if (!body.trim()) return;
    setDraft('');
    if (!(await comments.send(body))) setDraft(body);
  };
  const box = (
    <Editor
      d={d}
      value={draft}
      onChange={setDraft}
      label="Comment"
      placeholder="Leave a comment…"
      hint="@ to mention a teammate or one of your companions"
      onSubmit={send}
      size={wide ? 'short' : 'line'}
      plain={!wide}
      handle={editor}
      actions={<Button label="Comment" variant="primary" small disabled={!draft.trim()} onClick={send} />}
    />
  );
  if (wide) return box;
  return (
    <>
      <div {...stylex.props(styles.composer)}>
        <div {...stylex.props(styles.grow)}>{box}</div>
        <Button label="Comment" icon="up" iconOnly variant="primary" disabled={!draft.trim()} onClick={send} />
      </div>
      {draft && (
        <FormatBar
          keys={FORMAT_KEYS}
          onPress={(kind) => {
            editor.current?.format(kind);
          }}
        />
      )}
    </>
  );
}

function Activity({ composer, ...p }: ActivityProps & { composer: boolean }) {
  const { issueRef, card, d, whole, act } = p;
  const comments = useComments(act, issueRef, card, d);
  const entries = useMemo(() => (whole ? timeline(whole, d) : []), [whole, d]);
  return (
    <section {...stylex.props(styles.section)} aria-label="Activity">
      <h3 {...stylex.props(styles.label)}>Activity</h3>
      <ol {...stylex.props(styles.timeline)}>
        {entries.map((e) => (
          <li key={e.key}>
            {e.kind === 'log' ? (
              <span {...stylex.props(styles.event)}>
                <span {...stylex.props(styles.eventIcon)}>
                  <Icon name={e.icon} size={14} />
                </span>
                <span {...stylex.props(styles.eventText)}>
                  {e.text} · <When t={sec(e.at)} />
                </span>
              </span>
            ) : (
              <Thread d={d} card={card} entry={e} act={act} comments={comments} />
            )}
          </li>
        ))}
      </ol>
      {composer && <CommentBox {...p} />}
    </section>
  );
}

/** A companion (or an agent) asked by an @mention, on the writer's own agent: thinking with a live dot while it runs,
 * then why it could not answer. */
function RunRow({ d, run }: { d: DocketBoard; run: DocketMentionRun }) {
  const live = run.state === 'queued' || run.state === 'started';
  const name =
    (run.companion ? d.companions.find((c) => c.agent === run.agent && c.handle === run.companion)?.name : '') ||
    run.companion ||
    run.agent;
  return (
    <div {...stylex.props(styles.run)}>
      <Face kind={run.companion ? 'companion' : 'agent'} name={name} size={18} />
      {live && <PulseDot tone="info" />}
      <span>
        {live
          ? `${name} is ${run.state === 'queued' ? 'about to answer' : 'thinking'}…`
          : `${name} could not answer${run.reason ? `: ${run.reason}` : '.'}`}
      </span>
    </div>
  );
}

type Comments = ReturnType<typeof useComments>;

function Thread({
  d,
  card,
  entry,
  act,
  comments,
}: {
  d: DocketBoard;
  card: DocketCard;
  entry: Extract<Entry, { kind: 'thread' }>;
  act: DocketAct;
  comments: Comments;
}) {
  const [replying, setReplying] = useState(false);
  const [draft, setDraft] = useState('');
  const send = async () => {
    const body = draft;
    if (!body.trim()) return;
    setDraft('');
    if (!(await comments.send(body, entry.root.id))) setDraft(body);
  };
  const shared = { d, card, act, comments };
  return (
    <article {...stylex.props(styles.thread)} aria-label={`Comment by ${authorName(d, entry.root)}`}>
      <Comment
        c={entry.root}
        {...shared}
        onReply={() => {
          setReplying(true);
        }}
      />
      {(entry.replies.length > 0 || entry.runs.length > 0 || replying) && (
        <div {...stylex.props(styles.replies)}>
          {entry.replies.map((r) => (
            <Comment key={r.id} c={r} {...shared} />
          ))}
          {entry.runs.map((r) => (
            <RunRow key={r.id} d={d} run={r} />
          ))}
          {replying && (
            <div {...stylex.props(styles.replyBox)}>
              <Editor
                d={d}
                value={draft}
                onChange={setDraft}
                label="Reply"
                placeholder="Reply…"
                focusOnMount
                onSubmit={send}
                onCancel={() => {
                  setReplying(false);
                }}
                actions={
                  <>
                    <Button
                      label="Cancel"
                      variant="quiet"
                      small
                      onClick={() => {
                        setReplying(false);
                      }}
                    />
                    <Button label="Reply" variant="primary" small disabled={!draft.trim()} onClick={send} />
                  </>
                }
              />
            </div>
          )}
        </div>
      )}
    </article>
  );
}

const authorName = (d: DocketBoard, c: DocketComment) =>
  c.author.kind === 'person' && c.author.email === d.me.email ? 'You' : c.authorName;

function Comment({
  d,
  card,
  c,
  act,
  comments,
  onReply,
}: {
  d: DocketBoard;
  card: DocketCard;
  c: DocketComment;
  act: DocketAct;
  comments: Comments;
  onReply?: () => void;
}) {
  const { confirm } = useFeedback();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(c.body);
  const a = c.author;
  const mine = a.kind === 'person' && a.email === d.me.email;
  const name = authorName(d, c);
  const kind = a.kind === 'agent' ? (a.companion ? 'companion' : 'agent') : 'person';
  const react = (emoji: string) =>
    act(
      'react',
      { comment: c.id, emoji },
      { quiet: true, issue: comments.patch(c.id, (x) => ({ ...x, reactions: toggled(x.reactions, emoji, d.me.name) })) },
    );
  const save = async () => {
    if (!value.trim() || value === c.body) {
      setEditing(false);
      return;
    }
    const r = await act(
      'edit-comment',
      { comment: c.id, body: value },
      { quiet: true, issue: comments.patch(c.id, (x) => ({ ...x, body: value, edited: Date.now() })) },
    );
    if (r) setEditing(false);
  };
  const remove = async () => {
    const asked = c.linear ? 'Delete your comment? It is deleted in Linear too.' : 'Delete your comment?';
    if (!(await confirm(asked, { action: 'Delete', danger: true }))) return;
    await act('delete-comment', { comment: c.id }, { issue: comments.patch(c.id, (x) => ({ ...x, deleted: true })) });
  };
  // an answer from one of the viewer's own agents or companions goes to Linear only when its owner shares it
  const shareable = a.kind === 'agent' && d.me.agents.includes(a.agent) && !c.linear && !!card.linear.key;
  const menu = [
    ...(mine && !c.deleted
      ? [
          {
            label: 'Edit',
            icon: 'edit',
            onSelect: () => {
              setValue(c.body);
              setEditing(true);
            },
          },
          { label: 'Delete', icon: 'trash', danger: true, onSelect: remove },
        ]
      : []),
    ...(shareable && !c.deleted
      ? [{ label: 'Share to Linear', icon: 'send', onSelect: () => act('share-comment', { comment: c.id }) }]
      : []),
  ];
  return (
    <div {...stylex.props(styles.comment)}>
      <div {...stylex.props(styles.commentHead)}>
        <Face kind={kind} name={mine ? d.me.name : c.authorName} size={20} />
        <span {...stylex.props(styles.who)}>{name}</span>
        {kind === 'companion' && <span {...stylex.props(styles.mark)}>Companion</span>}
        {a.kind === 'linear' && <span {...stylex.props(styles.mark)}>Linear</span>}
        <When t={sec(c.created)} />
        {c.edited > 0 && !c.deleted && <span {...stylex.props(styles.mark)}>(edited)</span>}
        {card.linear.key && !c.linear && a.kind !== 'linear' && (
          <span {...stylex.props(styles.mark, styles.wideOnly)}>Only in Docket</span>
        )}
        <span {...stylex.props(styles.grow)} />
        {onReply && !c.deleted && <Button label="Reply" icon="reply" iconOnly variant="quiet" small onClick={onReply} />}
        {menu.length > 0 && <MoreMenu label={`More for the comment by ${name}`} entries={menu} />}
      </div>
      {c.deleted ? (
        <p {...stylex.props(styles.gone)}>This comment was deleted.</p>
      ) : editing ? (
        <Editor
          d={d}
          value={value}
          onChange={setValue}
          label="Edit the comment"
          focusOnMount
          onSubmit={save}
          onCancel={() => {
            setEditing(false);
          }}
          actions={
            <>
              <Button
                label="Cancel"
                variant="quiet"
                small
                onClick={() => {
                  setEditing(false);
                }}
              />
              <Button label="Save" variant="primary" small onClick={save} />
            </>
          }
        />
      ) : (
        <div {...stylex.props(styles.body)}>
          <Markdown text={c.body} />
        </div>
      )}
      {!c.deleted && (
        <div {...stylex.props(styles.reactions)}>
          {c.reactions.map((r) => (
            <Pressable
              key={r.emoji}
              look={[styles.reaction, r.mine && styles.reactionMine]}
              label={`${r.emoji} ${r.people.length}: ${r.people.join(', ')}${r.mine ? ' (press to take yours back)' : ''}`}
              onClick={() => react(r.emoji)}
            >
              {r.emoji} {r.people.length}
            </Pressable>
          ))}
          <MoreMenu
            label="Add a reaction"
            icon="smile"
            entries={d.reactions.map((emoji) => ({ label: emoji, onSelect: () => react(emoji) }))}
          />
        </div>
      )}
    </div>
  );
}

/** The viewer's reaction `emoji` added, or taken back when it was there. */
function toggled(list: DocketComment['reactions'], emoji: string, me: string): DocketComment['reactions'] {
  const at = list.find((r) => r.emoji === emoji);
  if (!at) return [...list, { emoji, people: [me], mine: true }];
  const people = at.mine ? at.people.filter((_, i) => i !== at.people.indexOf(me)) : [...at.people, me];
  return people.length
    ? list.map((r) => (r.emoji === emoji ? { ...r, people, mine: !at.mine } : r))
    : list.filter((r) => r.emoji !== emoji);
}
