import * as stylex from '@stylexjs/stylex';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useDocketCard, type DocketAct } from '../../api/docket';
import type { Docket, DocketCard, DocketComment, DocketIssue, DocketRelation, DocketRun } from '../../api/types';
import {
  assigneeName,
  bulkShown,
  findCard,
  historyLine,
  isClosedType,
  isRunning,
  RELATION_KINDS,
  RELATION_LABEL,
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
import { PrLine, RunLine, SpokenOnly, Waits } from './CardFace';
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
  StatusMark,
  StatusPicker,
  type AssigneePick,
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
  main: { display: 'grid', gap: space.xxl, minWidth: 0 },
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
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  section: { display: 'grid', gap: space.sm, minWidth: 0 },
  label: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    margin: 0,
    fontSize: text.xs,
    fontWeight: 600,
    color: colors.faint,
  },
  count: { fontWeight: 500, fontVariantNumeric: 'tabular-nums' },
  prose: { minWidth: 0, fontSize: text.body, overflowWrap: 'anywhere', cursor: 'text' },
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
  note: { margin: 0, fontSize: text.sm, color: colors.muted },
  plan: { display: 'grid', gap: space.xs, margin: 0, padding: 0, listStyle: 'none' },
  planItem: { display: 'flex', alignItems: 'flex-start', gap: space.sm, fontSize: text.md },
  check: {
    display: 'inline-grid',
    placeItems: 'center',
    width: 18,
    height: 18,
    flexShrink: 0,
    marginBlockStart: 1,
    borderRadius: radius.xs,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.control,
    color: colors.ok,
  },
  checkDone: { borderColor: colors.okLine, backgroundColor: colors.okSoft },
  planDone: { color: colors.muted, textDecoration: 'line-through' },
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

const ASK_TITLE = {
  plan: 'The plan waits for your OK',
  merge: 'Ready to merge',
  start: 'Start it?',
  stop: 'Stop the run?',
  project: 'Which repository?',
};

export interface PanelHandlers {
  act: DocketAct;
  onMove: (id: string, status: string, before: string | null) => unknown;
  onAssign: (card: DocketCard, on?: boolean, persona?: string) => unknown;
  onOpen: (id: string) => void;
  onCreate: (preset: IssuePreset) => void;
  onClose: () => void;
}

/** An issue whole, as Linear lays one out: a panel at the right on a desktop (its properties in a rail), a sheet on a
 * phone (its properties a row of chips). Its title and description to edit in place, any decision waiting on you,
 * the agent's run, its sub-issues and relations, and one activity of comments and history with a composer. `issue`
 * is its id or identifier (the address's). */
export function IssuePanel({
  agent,
  d,
  issue,
  side,
  ...h
}: { agent: string; d: Docket; issue: string | null; side: boolean } & PanelHandlers) {
  const whole = useDocketCard(agent, issue);
  // the board's copy first (it moves at once), then the issue's own read
  const board = findCard(d.cards, issue);
  const card =
    board ??
    (whole.data?.card ? { ...whole.data.card, children: [0, 0] as [number, number], comments: 0, blocked: false } : undefined);
  // a phone's issue is a page of its own, as in Linear's app: back, its identifier, its other actions
  if (!side)
    return (
      <FullSheet
        open={issue !== null}
        onClose={h.onClose}
        label={card ? card.identifier : 'Issue'}
        close={{ label: 'Back', icon: 'back' }}
        initialFocus="content"
        action={card && <IssueMenu agent={agent} card={card} />}
      >
        {card && issue !== null && (
          <Body key={card.id} agent={agent} issueRef={issue} card={card} d={d} whole={whole.data} {...h} />
        )}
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
      {card && issue !== null && (
        <Body key={card.id} agent={agent} issueRef={issue} card={card} d={d} whole={whole.data} {...h} />
      )}
    </Sheet>
  );
}

const linkTo = (agent: string, card: DocketCard) => `${window.location.origin}/agents/${agent}/docket/${card.identifier}`;

function useCopyLink(agent: string, card: DocketCard) {
  const { toast } = useFeedback();
  return async () => {
    try {
      await navigator.clipboard.writeText(linkTo(agent, card));
      toast(`Copied the link to ${card.identifier}.`);
    } catch {
      toast('The browser kept the clipboard closed.', true);
    }
  };
}

/** The phone's ⋯ on an issue: its link, and Linear's copy. */
function IssueMenu({ agent, card }: { agent: string; card: DocketCard }) {
  const copy = useCopyLink(agent, card);
  return (
    <MoreMenu
      label={`More for ${card.identifier}`}
      round
      entries={[
        { label: 'Copy link', icon: 'link', onSelect: copy },
        ...(card.linear_url
          ? [{ label: 'Open in Linear', icon: 'ext', onSelect: () => window.open(card.linear_url, '_blank', 'noopener') }]
          : []),
      ]}
    />
  );
}

const PANEL_KEYS: Partial<Record<string, PickKind>> = { s: 'status', p: 'priority', a: 'assignee', l: 'labels' };

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));

function Body({
  agent,
  issueRef,
  card,
  d,
  whole,
  ...h
}: { agent: string; issueRef: string; card: DocketCard; d: Docket; whole: DocketIssue | undefined } & PanelHandlers) {
  const wide = useWide();
  const copy = useCopyLink(agent, card);
  const [editing, setEditing] = useState(false);
  const edit = (values: Record<string, unknown>) =>
    h.act(
      { op: 'edit', card: card.id, ...values },
      { shown: (x) => ({ ...x, cards: x.cards.map((c) => (c.id === card.id ? { ...c, ...values } : c)) }), quiet: true },
    );
  // opening an issue reads its mentions and replies
  const unread = d.notices.items.some((n) => n.card === card.id && !n.read);
  const { act } = h;
  useEffect(() => {
    if (unread) void act({ op: 'read', card: card.id }, { quiet: true });
  }, [unread, card.id, act]);
  const assign = (pick: AssigneePick) =>
    pick.kind === 'person' ? edit({ assignee: pick.person }) : h.onAssign(card, pick.on, pick.persona);
  const properties = (look: PickLook): [string, ReactNode][] => [
    [
      'Status',
      <StatusPicker
        key="s"
        d={d}
        look={look}
        value={card.status}
        onChange={(s) => s !== card.status && h.onMove(card.id, s, null)}
      />,
    ],
    ['Priority', <PriorityPicker key="p" look={look} value={card.priority} onChange={(priority) => edit({ priority })} />],
    ['Assignee', <AssigneePicker key="a" d={d} look={look} value={card} onChange={assign} />],
    ['Labels', <LabelPicker key="l" d={d} look={look} value={card.labels} onChange={(labels) => edit({ labels })} />],
    ...(d.estimates.length
      ? [
          [
            'Estimate',
            <EstimatePicker key="e" d={d} look={look} value={card.estimate} onChange={(estimate) => edit({ estimate })} />,
          ] as [string, ReactNode],
        ]
      : []),
    ['Due', <DuePicker key="due" look={look} value={card.due} onChange={(due) => edit({ due })} />],
    [
      'Parent',
      <IssuePicker
        key="parent"
        d={d}
        look={look}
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
    if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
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
    h.act(
      { op: 'bulk', cards: [card.id], values },
      { shown: (x) => ({ ...x, cards: bulkShown(x.cards, [card.id], values, Date.now() / 1000) }), quiet: true },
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
                in {d.cards.find((c) => c.id === card.parent)?.identifier ?? 'its parent'}
              </Pressable>
            )}
            <span {...stylex.props(styles.grow)} />
            {wide && (
              <>
                <Button label="Copy link" icon="link" iconOnly variant="quiet" small onClick={copy} />
                {card.linear_url && (
                  <LinkButton to={card.linear_url} label="Open in Linear" icon="ext" iconOnly variant="quiet" small />
                )}
                <Button label="Close" icon="x" iconOnly variant="quiet" small onClick={h.onClose} />
              </>
            )}
          </div>
          <TitleField key={card.title} title={card.title} onSave={(title) => edit({ title })} />
          {!wide && (
            <ChipRow label="Properties" wrap>
              {properties('chip').map(([, picker]) => picker)}
            </ChipRow>
          )}
          <Description d={d} body={card.body} editing={editing} setEditing={setEditing} onSave={(body) => edit({ body })} />
          {card.ask && <Decision card={card} d={d} act={h.act} />}
          <Pipeline card={card} d={d} {...h} />
          <SubIssues card={card} d={d} ids={whole?.children ?? []} {...h} />
          <Relations card={card} d={d} relations={whole?.relations ?? []} {...h} />
          <Activity issueRef={issueRef} card={card} d={d} whole={whole} act={h.act} composer={wide} />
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
                <span {...stylex.props(styles.railLabel)}>Repository</span>
                <PickMenu
                  label={card.project || 'Pick one'}
                  icon="files"
                  value={card.project}
                  options={d.projects.map((p) => ({ value: p, label: p }))}
                  onChange={(project) => {
                    void edit({ project });
                  }}
                />
              </div>
            )}
          </aside>
        )}
      </div>
      {/* a phone's composer waits on the foot of the page, and rides the keyboard */}
      {!wide && (
        <Dock label="Comment">
          <CommentBox issueRef={issueRef} card={card} d={d} whole={whole} act={h.act} />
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
 * Cmd+Enter, Escape drops the change. */
function Description({
  d,
  body,
  editing,
  setEditing,
  onSave,
}: {
  d: Docket;
  body: string;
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

/** What the card waits on you for, decided right here. A merge OK can be taken back for 6 seconds. */
function Decision({ card, d, act }: { card: DocketCard; d: Docket; act: DocketAct }) {
  const a = card.ask;
  const now = useNow(1000);
  const { undoable } = useFeedback();
  const [changing, setChanging] = useState(false);
  const [project, setProject] = useState(card.project || d.projects[0] || '');
  if (!a) return null;
  const decide = (yes: boolean, extra: Record<string, unknown> = {}) => act({ op: 'decide', card: card.id, yes, ...extra });
  const undo = async () =>
    (await act({ op: 'undo', card: card.id }, { quiet: true, rethrow: true }))?.message ?? 'Undone: nothing was merged.';
  const merging = a.kind === 'merge' && a.merge_at > now;
  return (
    <section {...stylex.props(styles.ask)} aria-label="Needs you">
      <div {...stylex.props(styles.askHead)}>
        <Icon name="alert" size={15} />
        Needs you · {ASK_TITLE[a.kind]}
      </div>
      <p {...stylex.props(styles.askText)}>{a.text}</p>
      {merging ? (
        <div {...stylex.props(styles.row)}>
          <span {...stylex.props(styles.note)}>Merging in {Math.max(1, Math.ceil(a.merge_at - now))} s</span>
          <Button label="Undo" small onClick={() => act({ op: 'undo', card: card.id })} />
        </div>
      ) : a.kind === 'project' ? (
        <div {...stylex.props(styles.row)}>
          <PickMenu
            label={project || 'Pick one'}
            icon="files"
            value={project}
            options={d.projects.map((p) => ({ value: p, label: p }))}
            onChange={setProject}
          />
          <Button
            label="Work there"
            variant="primary"
            small
            disabled={!project}
            onClick={() => decide(true, { text: project })}
          />
        </div>
      ) : (
        <div {...stylex.props(styles.row)}>
          <Button
            label={a.yes || 'Yes'}
            variant="primary"
            small
            onClick={async () => {
              const r = await decide(true);
              if (r && a.kind === 'merge') undoable(`Merging ${card.pr || card.title}`, Date.now() + 6000, undo, 'Merges in');
            }}
          />
          <Button label={a.no || 'No'} small variant={a.kind === 'plan' ? 'danger' : 'default'} onClick={() => decide(false)} />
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
      {changing && (
        <SubmitField
          placeholder="What to do differently"
          button="Send"
          onSubmit={async (text) => {
            if (text.trim() && (await decide(false, { text: text.trim() }))) setChanging(false);
          }}
        />
      )}
    </section>
  );
}

/** The agent's work on it: Plan → Work → PR → Review → Merge (the step it is on in its colour: steel running, amber
 * waiting on you, coral failed), the plan's steps, the pull request, and Start, Stop, the T3 chat and Archive. */
function Pipeline({ card, d, act, onAssign, onClose }: { card: DocketCard; d: Docket } & PanelHandlers) {
  const now = useNow(30_000);
  const { confirm } = useFeedback();
  const running = isRunning(card);
  const step = stepOf(card);
  const closed = isClosedType(d.statuses.find((s) => s.id === card.status)?.type ?? 'backlog');
  const archive = async () => {
    const ok = await confirm(
      `Archive “${card.title}”? It leaves the board${card.linear_key ? '; in Linear it is canceled, never deleted' : ''}.`,
      { action: 'Archive', danger: true },
    );
    if (ok && (await act({ op: 'archive', card: card.id }))) onClose();
  };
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
            here && card.waits_on === 'you'
              ? styles.stepWaits
              : here && (card.stage === 'failed' || card.waits_on === 'stuck')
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
        {card.stage ? (
          <RunLine card={card} now={now} />
        ) : (
          <span {...stylex.props(styles.note)}>
            {card.agent ? 'The agent picks it up from Ready.' : 'Not assigned to the agent: it waits for you.'}
          </span>
        )}
        {running && card.waits_on === '' && <LiveLine />}
      </div>
      {card.note && <p {...stylex.props(styles.note)}>{card.note}</p>}
      {card.risk && (
        <p {...stylex.props(styles.note)}>
          Risk: {card.risk}
          {card.reasons.length ? ` (${card.reasons.join(', ')})` : ''}
        </p>
      )}
      {card.plan.length > 0 && (
        <section {...stylex.props(styles.section)} aria-label="Plan">
          <h4 {...stylex.props(styles.label)}>Plan</h4>
          <ul {...stylex.props(styles.plan)}>
            {card.plan.map((s) => (
              <li key={s.text} {...stylex.props(styles.planItem)}>
                <span {...stylex.props(styles.check, s.done && styles.checkDone)} aria-hidden>
                  {s.done && <Icon name="check" size={13} />}
                </span>
                <span {...stylex.props(s.done && styles.planDone)}>
                  <SpokenOnly>{s.done ? 'Done: ' : 'To do: '}</SpokenOnly>
                  {s.text}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {card.pr && (
        <div {...stylex.props(styles.row)}>
          <PrLine card={card} />
          {card.rounds > 0 && (
            <span {...stylex.props(styles.note)}>
              · fix round {card.rounds} of {d.settings.rounds}
            </span>
          )}
          {card.pr_url && <LinkButton to={card.pr_url} label={`Open ${card.pr}`} icon="github" small />}
        </div>
      )}
      {(card.synced !== 'ok' || card.branch) && (
        <div {...stylex.props(styles.row)}>
          {card.branch && <code {...stylex.props(styles.note)}>{card.branch}</code>}
          {card.synced === 'pending' && <span {...stylex.props(styles.note)}>Syncing with Linear…</span>}
          {card.synced === 'error' && (
            <>
              <span {...stylex.props(styles.note)}>{card.sync_note || 'Not synced with Linear'}</span>
              <Button label="Retry" icon="refresh" small onClick={() => act({ op: 'retry', card: card.id })} />
            </>
          )}
        </div>
      )}
      <div {...stylex.props(styles.actions)}>
        <Button
          label={card.agent ? 'Take off the agent' : 'Assign to the agent'}
          icon="bot"
          small
          variant={card.agent ? 'default' : 'primary'}
          onClick={() => onAssign(card, !card.agent)}
        />
        {!running && !closed && (
          <Button label="Start now" icon="power" small onClick={() => act({ op: 'start', card: card.id })} />
        )}
        {running && <Button label="Stop" icon="x" small onClick={() => act({ op: 'stop', card: card.id })} />}
        {card.thread_link && <LinkButton to={card.thread_link} label="Open the T3 chat" icon="chat" small />}
        {card.linear_url && <LinkButton to={card.linear_url} label="Open in Linear" icon="ext" small />}
        <Button label="Archive" icon="trash" small variant="danger" onClick={archive} />
      </div>
    </section>
  );
}

function IssueLine({ d, c, onOpen, children }: { d: Docket; c: DocketCard; onOpen: (id: string) => void; children?: ReactNode }) {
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
function SubIssues({ card, d, ids, act, onOpen, onCreate }: { card: DocketCard; d: Docket; ids: string[] } & PanelHandlers) {
  const wide = useWide();
  const [title, setTitle] = useState('');
  const kids = ids.map((id) => d.cards.find((c) => c.id === id)).filter((c): c is DocketCard => !!c);
  const done = kids.filter((k) => isClosedType(d.statuses.find((s) => s.id === k.status)?.type ?? 'backlog')).length;
  const statusFor = isClosedType(d.statuses.find((s) => s.id === card.status)?.type ?? 'backlog') ? undefined : card.status;
  const add = async () => {
    if (!title.trim()) return;
    const r = await act(
      { op: 'create', title: title.trim(), parent: card.id, ...(statusFor ? { status: statusFor } : {}) },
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
      {wide ? (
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
      )}
    </section>
  );
}

/** Blocks, blocked by, related, duplicates: each a line that opens the other issue, with a way to remove it; Add
 * relation asks for the kind, then the issue. */
function Relations({
  card,
  d,
  relations,
  act,
  onOpen,
}: { card: DocketCard; d: Docket; relations: DocketRelation[] } & PanelHandlers) {
  const [kind, setKind] = useState<(typeof RELATION_KINDS)[number] | null>(null);
  const shown = relations
    .map((r) => ({ r, c: d.cards.find((x) => x.id === r.card) }))
    .filter((x): x is { r: DocketRelation; c: DocketCard } => !!x.c);
  const relate = async (to: string) => {
    if (kind && to) await act({ op: 'relate', card: card.id, type: kind, to });
    setKind(null);
  };
  return (
    <section {...stylex.props(styles.section)} aria-label="Relations">
      <div {...stylex.props(styles.row)}>
        <h3 {...stylex.props(styles.label)}>Relations</h3>
        <span {...stylex.props(styles.grow)} />
        <PickMenu
          label="Add relation"
          icon="plus"
          value=""
          options={RELATION_KINDS.map((k) => ({ value: k, label: `${RELATION_LABEL[k]}…` }))}
          onChange={(k) => {
            if (k) setKind(k);
          }}
        />
      </div>
      {shown.length > 0 && (
        <ul {...stylex.props(styles.issues)}>
          {shown.map(({ r, c }) => (
            <IssueLine key={r.id} d={d} c={c} onOpen={onOpen}>
              <span {...stylex.props(styles.mark)}>{RELATION_LABEL[r.type]}</span>
              <Button
                label={`Remove: ${RELATION_LABEL[r.type].toLowerCase()} ${c.identifier}`}
                icon="x"
                iconOnly
                variant="quiet"
                small
                onClick={() => act({ op: 'unrelate', card: card.id, relation: r.id })}
              />
            </IssueLine>
          ))}
        </ul>
      )}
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
    </section>
  );
}

type Entry =
  | { at: number; kind: 'log'; key: string; icon: string; text: string }
  | { at: number; kind: 'thread'; key: string; root: DocketComment; replies: DocketComment[]; runs: DocketRun[] }
  | { at: number; kind: 'run'; key: string; run: DocketRun };

/** The history and the comment threads in one timeline, oldest first (a thread at its first comment's time). */
function timeline(whole: DocketIssue, d: Docket): Entry[] {
  const status = (id: string) => d.statuses.find((s) => s.id === id)?.name ?? (id || 'none');
  const issue = (id: string) => d.cards.find((c) => c.id === id)?.identifier ?? 'another issue';
  const out: Entry[] = [];
  whole.log.forEach((e, i) => {
    const line = historyLine(e, status, issue);
    if (line) out.push({ at: e.at, kind: 'log', key: `log-${i}`, ...line });
  });
  for (const root of whole.comments.filter((c) => !c.parent))
    out.push({
      at: root.created,
      kind: 'thread',
      key: root.id,
      root,
      replies: whole.comments.filter((c) => c.parent === root.id).sort((a, b) => a.created - b.created),
      runs: whole.runs.filter((r) => r.root === root.id && !r.comment),
    });
  for (const run of whole.runs.filter((r) => !r.root && (r.state === 'queued' || r.state === 'running' || r.state === 'failed')))
    out.push({ at: run.asked, kind: 'run', key: run.id, run });
  return out.sort((a, b) => a.at - b.at);
}

const ownerComment = (body: string, parent: string): DocketComment => ({
  id: crypto.randomUUID(),
  parent,
  body,
  author: { kind: 'owner', id: 'owner', name: '' },
  created: Date.now() / 1000,
  edited: 0,
  deleted: false,
  reactions: [],
  mentions: [],
  local: false,
  run: '',
  synced: 'pending',
  sync_note: '',
});

/** Comments go up at once and come back with the agent's copy; a refused one is put back in the composer. */
function useComments(act: DocketAct, issueRef: string, card: DocketCard, runs: DocketRun[]) {
  const { toast } = useFeedback();
  const send = async (body: string, parent = '') => {
    const c = ownerComment(body.trim(), parent);
    const reply = await act(
      { op: 'comment', card: card.id, body: c.body, parent, id: c.id },
      { issue: { ref: issueRef, shown: (i) => ({ ...i, comments: [...i.comments, c] }) }, quiet: true },
    );
    if (reply?.message.startsWith('Asked')) toast(reply.message);
    return !!reply;
  };
  const patch = (id: string, change: (c: DocketComment) => DocketComment) => ({
    ref: issueRef,
    shown: (i: DocketIssue) => ({ ...i, comments: i.comments.map((c) => (c.id === id ? change(c) : c)) }),
  });
  return { send, patch, runs };
}

interface ActivityProps {
  issueRef: string;
  card: DocketCard;
  d: Docket;
  whole: DocketIssue | undefined;
  act: DocketAct;
}

/** A new comment: Cmd+Enter or Comment sends it; on a phone it sits in the page's Dock, its formatting keys over it. */
function CommentBox({ issueRef, card, d, whole, act }: ActivityProps) {
  const wide = useWide();
  const [draft, setDraft] = useState('');
  const editor = useRef<EditorHandle>(null);
  const comments = useComments(act, issueRef, card, whole?.runs ?? []);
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
      hint="@ to mention a person or a companion"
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
  const comments = useComments(act, issueRef, card, whole?.runs ?? []);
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
                  {e.text} · <When t={e.at} />
                </span>
              </span>
            ) : e.kind === 'run' ? (
              <RunRow d={d} run={e.run} />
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

/** A companion asked to answer: "QA is thinking…" with a live dot while it runs, then what became of it. */
function RunRow({ d, run }: { d: Docket; run: DocketRun }) {
  const live = run.state === 'queued' || run.state === 'running';
  return (
    <div {...stylex.props(styles.run)}>
      <Face d={d} kind={run.persona ? 'persona' : 'agent'} id={run.persona} name={run.name || d.agent} size={18} />
      {live && <PulseDot tone="info" />}
      <span>
        {live
          ? `${run.name || 'The agent'} is ${run.state === 'queued' ? 'about to answer' : 'thinking'}…`
          : run.state === 'failed'
            ? `${run.name || 'The agent'} could not answer${run.note ? `: ${run.note}` : '.'}`
            : `${run.name || 'The agent'} answered.`}
      </span>
      {run.link && <LinkButton to={run.link} label="Open the T3 chat" icon="chat" small variant="quiet" />}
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
  d: Docket;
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

const authorName = (d: Docket, c: DocketComment) => {
  if (c.author.kind === 'owner') return 'You';
  if (c.author.kind === 'agent') return d.agent;
  if (c.author.kind === 'persona') return d.personas.find((p) => p.id === c.author.id)?.name ?? c.author.name;
  return c.author.name || assigneeName(c.author);
};

function Comment({
  d,
  card,
  c,
  act,
  comments,
  onReply,
}: {
  d: Docket;
  card: DocketCard;
  c: DocketComment;
  act: DocketAct;
  comments: Comments;
  onReply?: () => void;
}) {
  const { confirm } = useFeedback();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(c.body);
  const mine = c.author.kind === 'owner';
  const me = d.people.find((p) => p.me);
  const name = authorName(d, c);
  const kind = c.author.kind === 'owner' || c.author.kind === 'person' ? 'person' : c.author.kind;
  // a companion's or the agent's answer links to the T3 chat it came from
  const chat = c.run ? comments.runs.find((r) => r.id === c.run)?.link : undefined;
  const react = (emoji: string) =>
    act(
      { op: 'react', comment: c.id, emoji },
      {
        quiet: true,
        issue: comments.patch(c.id, (x) => ({ ...x, reactions: toggled(x.reactions, emoji) })),
      },
    );
  const save = async () => {
    if (!value.trim() || value === c.body) {
      setEditing(false);
      return;
    }
    const r = await act(
      { op: 'comment_edit', comment: c.id, body: value },
      { quiet: true, issue: comments.patch(c.id, (x) => ({ ...x, body: value, edited: Date.now() / 1000 })) },
    );
    if (r) setEditing(false);
  };
  const remove = async () => {
    const asked = card.linear_key && !c.local ? 'Delete your comment? It is deleted in Linear too.' : 'Delete your comment?';
    if (!(await confirm(asked, { action: 'Delete', danger: true }))) return;
    await act({ op: 'comment_delete', comment: c.id }, { issue: comments.patch(c.id, (x) => ({ ...x, deleted: true })) });
  };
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
    ...(c.local && card.linear_key && (c.author.kind === 'persona' || c.author.kind === 'agent') && !c.deleted
      ? [{ label: 'Share to Linear', icon: 'send', onSelect: () => act({ op: 'share', comment: c.id }) }]
      : []),
  ];
  return (
    <div {...stylex.props(styles.comment)}>
      <div {...stylex.props(styles.commentHead)}>
        <Face
          d={d}
          kind={kind}
          id={c.author.id}
          name={kind === 'person' ? (mine ? (me?.name ?? 'You') : name) : name}
          size={20}
        />
        <span {...stylex.props(styles.who)}>{name}</span>
        {c.author.kind === 'persona' && <span {...stylex.props(styles.mark)}>Companion</span>}
        <When t={c.created} />
        {c.edited > 0 && !c.deleted && <span {...stylex.props(styles.mark)}>(edited)</span>}
        {c.local && <span {...stylex.props(styles.mark, styles.wideOnly)}>Only in Docket</span>}
        {c.synced === 'pending' && <span {...stylex.props(styles.mark)}>Sending…</span>}
        {c.sync_note && <span {...stylex.props(styles.mark)}>{c.sync_note}</span>}
        <span {...stylex.props(styles.grow)} />
        {chat && <LinkButton to={chat} label="Open the T3 chat" icon="chat" iconOnly variant="quiet" small />}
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
          {c.reactions.map((r) => {
            const on = r.people.some((p) => p.id === 'owner');
            return (
              <Pressable
                key={r.emoji}
                look={[styles.reaction, on && styles.reactionMine]}
                label={`${r.emoji} ${r.people.length}: ${r.people.map((p) => (p.id === 'owner' ? 'you' : p.name)).join(', ')}${on ? ' (press to take yours back)' : ''}`}
                onClick={() => react(r.emoji)}
              >
                {r.emoji} {r.people.length}
              </Pressable>
            );
          })}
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

/** The owner's reaction `emoji` added, or taken back when it was there. */
function toggled(list: DocketComment['reactions'], emoji: string): DocketComment['reactions'] {
  const at = list.find((r) => r.emoji === emoji);
  if (!at) return [...list, { emoji, people: [{ id: 'owner', name: '' }] }];
  const mine = at.people.some((p) => p.id === 'owner');
  const people = mine ? at.people.filter((p) => p.id !== 'owner') : [...at.people, { id: 'owner', name: '' }];
  return people.length ? list.map((r) => (r.emoji === emoji ? { ...r, people } : r)) : list.filter((r) => r.emoji !== emoji);
}
