import { useEffect, useState, type ReactNode } from 'react';
import { useLocation, useParams } from 'react-router';
import { ApiError } from '@/shared/api/client';
import { openOutside } from '@/shared/api/embed';
import { useOpenT3 } from '@/shared/api/t3';
import { isT3Link } from '@/shared/utils/t3';
import { clipWords, errorText, oneLine } from '@agentlab/core/text-rules';
import type { Tier } from '@agentlab/core/models';
import {
  useDocketAct,
  useDocketBoard,
  useDocketBoards,
  useDocketInbox,
  useDocketIssue,
  type DocketAct,
} from '@/features/docket/api/docket';
import type {
  AskView as DocketAsk,
  Board as DocketBoard,
  Issue as DocketIssue,
  IssueCard as DocketCard,
} from '@agentlab/core/docket';
import {
  bulkShown,
  findCard,
  haltLine,
  isClosedType,
  isHalting,
  isRunning,
  mentionsOf,
  myAgent,
  PRIORITY_LABEL,
  RELATION_KINDS,
  RELATION_LABEL,
  RESUME_LABEL,
  roleAtLeast,
  runNote,
  stepsOf,
  type BulkValues,
  estimateLabel,
} from '@/features/docket/utils/docket';
import { toggleTask } from '@/features/docket/utils/editing';
import { useFeedback } from '@/shared/hooks/feedback';
import { ago, dayMonth, plural } from '@/shared/utils/format';
import { SECOND_MS } from '@/shared/utils/time-units';
import { couldNot } from '@/shared/utils/jobs';
import {
  useWide,
  useNow,
  AddChip,
  AgentMark,
  BarButton,
  ChipMenu,
  ChipRow,
  FieldRow,
  BoardGlyph,
  GlyphTile,
  Inline,
  link,
  page,
  PickerSheet,
  press,
  RowMenu,
  say,
  Screen,
  SheetChip,
  Stack,
  Text,
  type RowAction,
  Button,
  Disclosure,
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
} from '@agentlab/ui';
import {
  AgentPanel,
  AgentRow,
  IssueHead,
  IssueLayout,
  IssueSection,
  IssueTitle,
  RailGroup,
  RailRow,
} from '@/features/docket/components/IssuePage';
import { DecisionCard } from '@/shared/components/DecisionCard';
import { Editor, Prose, type Upload } from '@/features/docket/components/Editor';
import { Activity, useIssueUpload } from './Activity';
import { EditSheet } from './EditSheet';
import { LabelDot, LabelPill, PriorityIcon, StatusMark } from '@/features/docket/components/IssueMarks';
import { Markdown } from '@/shared/components/Markdown';
import { RunLine, RunSteps, Waits } from '@/features/docket/components/IssueCard';
import { DoneWhen } from '@/features/docket/components/DoneWhen';
import { MergedWork } from './MergedWork';
import { useShell, type IssuePreset } from '@/shared/hooks/shell';
import { useBack } from '@/shared/hooks/history';
import { actorMark, IssuePick, MoveIssues, moveTargets, PropSheet, useStopFirst, type PickKind } from './picks';

// One issue whole, as Linear's app lays it out: its key small in the bar and its title as the heading, its properties
// as chips right under it (a rail at the right on a desktop), what waits on you, the description, the agent's card,
// its sub-issues, relations and links, and its Activity. A phone's page shows only what is there; a viewer reads it
// all and comments.

const NOTE_MAX = 200; // a longer note on the run is cut here, and whole behind Details

const ASK: Record<DocketAsk['kind'], { title: string; yes: string; no: string }> = {
  plan: { title: 'The plan waits for your OK', yes: 'Approve the plan', no: 'Not this plan' },
  merge: { title: 'Ready to merge', yes: 'Merge', no: 'Not yet' },
  start: { title: 'Start it?', yes: 'Start', no: 'Not now' },
  stop: { title: 'Stop the run?', yes: 'Stop it', no: 'Keep going' },
  question: { title: 'A question for you', yes: 'Send', no: 'Skip' },
  stalled: { title: 'Its chat went quiet', yes: 'Nudge', no: 'Stop' },
};

// S, P, A and L change the issue, as on the board; E edits its description
const KEYS: Partial<Record<string, PickKind>> = { s: 'status', p: 'priority', a: 'assignee', l: 'labels' };

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
const dialogOpen = () => !!document.querySelector('[role="dialog"][data-open]:not([data-ending-style])');

/** Linear's cycle as a line: "Cycle 12" or "Cycle 12 · Polish". */
const cycleLine = ({ cycle }: Pick<DocketCard, 'cycle'>) =>
  cycle ? `Cycle ${cycle.number}${cycle.name && cycle.name !== String(cycle.number) ? ` · ${cycle.name}` : ''}` : '';

/** Where a new sub-issue starts: its parent's status while that is open. */
const openStatus = (d: DocketBoard, card: DocketCard) =>
  isClosedType(d.statuses.find((s) => s.id === card.status)?.type ?? 'backlog') ? undefined : card.status;

const linkTo = (card: DocketCard) => `${window.location.origin}/docket/${card.identifier}`;

export default function IssuePage() {
  const { ref = '' } = useParams();
  const upper = ref.toUpperCase();
  const boardKey = upper.split('-')[0] ?? '';
  const board = useDocketBoard(boardKey);
  const whole = useDocketIssue(upper);
  const d = board.data;
  const card = (d && findCard(d.issues, upper)) ?? whole.data?.issue;
  const back = { label: d?.board.name ?? 'Docket', to: `/docket/${boardKey}` };
  const missing = whole.error instanceof ApiError && whole.error.status === 404;
  if (!card || !d)
    return (
      <Screen inline title={upper} back={back}>
        {whole.error || board.error ? (
          <EmptyState
            icon={<Icon name={missing ? 'key' : 'alert'} />}
            tone="warn"
            title={missing ? `No issue ${upper} for you` : "Can't open this issue"}
          >
            {missing
              ? 'It does not exist, or its board is not shared with you: its owners add people.'
              : (whole.error ?? board.error)?.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={8} />
        )}
      </Screen>
    );
  return <Body key={card.id} d={d} card={card} whole={whole.data} back={back} />;
}

function Body({
  d,
  card,
  whole,
  back,
}: {
  d: DocketBoard;
  card: DocketCard;
  whole: DocketIssue | undefined;
  back: { label: string; to: string };
}) {
  const act = useDocketAct(d.board.key);
  const upload = useIssueUpload(d, card);
  const goBack = useBack();
  const { confirm, undoable } = useFeedback();
  const stopFirst = useStopFirst(d);
  const { newIssue } = useShell();
  const boards = useDocketBoards().data?.boards ?? [];
  const canEdit = roleAtLeast(d.board.role, 'member');
  const [kind, setKind] = useState<PickKind | null>(null);
  // the description in the page on a desktop; on a phone the title or description in a sheet
  const [editing, setEditing] = useState<'title' | 'body' | null>(null);
  const [addingLink, setAddingLink] = useState(false);
  const [relation, setRelation] = useState<(typeof RELATION_KINDS)[number] | null>(null);
  const wide = useWide();
  const [moving, setMoving] = useState<DocketCard[] | null>(null);
  const [movingTo, setMovingTo] = useState<Parameters<typeof MoveIssues>[0]['to']>(null);
  const status = d.statuses.find((s) => s.id === card.status);
  const subscribed = whole?.issue.subscribed ?? false;
  const edit = (values: Record<string, unknown>) =>
    act(
      'edit-issue',
      { issue: card.id, ...values },
      {
        shown: (x) => ({ ...x, issues: x.issues.map((c) => (c.id === card.id ? { ...c, ...values } : c)) }),
        quiet: true,
      },
    );
  const change = async (values: BulkValues) =>
    (await stopFirst([card], values)) &&
    act(
      'bulk',
      { issues: [card.id], values },
      { shown: (x) => ({ ...x, issues: bulkShown(x.issues, [card.id], values, Date.now()) }), quiet: true },
    );
  // opening an issue reads its mentions, replies and asks
  const unread = useDocketInbox().data?.items.some((n) => n.issue === card.identifier && !n.read) ?? false;
  useEffect(() => {
    if (unread) void act('read-inbox', { issue: card.id }, { quiet: true });
  }, [unread, card.id, act]);
  // a link to a comment or to the ask (Needs you's rows) opens at it once the comments are in
  const { hash } = useLocation();
  const loaded = !!whole;
  useEffect(() => {
    if (!hash || !loaded) return;
    document.querySelector(`#${CSS.escape(decodeURIComponent(hash.slice(1)))}`)?.scrollIntoView({ block: 'center' });
  }, [hash, loaded]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || dialogOpen() || !canEdit) return;
      const k = KEYS[e.key];
      if (e.key === 'e') {
        e.preventDefault();
        setEditing('body');
      } else if (k) {
        e.preventDefault();
        setKind(k);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [canEdit]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(linkTo(card));
      say(`Copied the link to ${card.identifier}`);
    } catch {
      say('The browser kept the clipboard closed', { bad: true });
    }
  };
  const archive = async () => {
    const ok = await confirm(
      `Archive “${card.title}”? It leaves the board${card.linear.key ? '; in Linear it is canceled, never deleted' : ''}.`,
      { action: 'Archive', danger: true },
    );
    if (!ok || !(await act('archive-issue', { issue: card.id }, { quiet: true }))) return;
    goBack(back.to);
    undoable(`Archived ${card.identifier}.`, Date.now() + 6000, async () => {
      await act('unarchive-issue', { issue: card.id }, { quiet: true, rethrow: true });
      return `${card.identifier} is back.`;
    });
  };
  const subscribe = () => act('subscribe', { issue: card.id, on: !subscribed });
  const elsewhere = moveTargets(boards, d.board.key);
  const description = whole?.issue.body ?? '';
  const more: RowAction[] = [
    // a desktop has its button under the words
    ...(canEdit && !wide && description.trim()
      ? [
          {
            label: 'Edit the description',
            icon: 'edit',
            onSelect: () => {
              setEditing('body');
            },
          },
        ]
      : []),
    { label: 'Copy link', icon: 'link', onSelect: () => void copy() },
    ...(card.linear.url
      ? [
          {
            label: 'Open in Linear',
            icon: 'external',
            onSelect: () => {
              openOutside(card.linear.url);
            },
          },
        ]
      : []),
    ...(canEdit
      ? [
          {
            label: 'Add link…',
            icon: 'link',
            onSelect: () => {
              setAddingLink(true);
            },
          },
        ]
      : []),
    ...(canEdit && elsewhere.length
      ? [
          {
            label: 'Move to board…',
            icon: 'board',
            onSelect: () => {
              setMoving([card]);
            },
          },
        ]
      : []),
    ...(canEdit ? [{ label: 'Archive', icon: 'archive', danger: true, onSelect: () => void archive() }] : []),
  ];
  const create = (preset: IssuePreset) => {
    newIssue({ ...preset, board: d.board.key });
  };
  // the issue it duplicates: on the board it opens, only in Linear it links there
  const duplicate = card.duplicateOf
    ? (whole?.relations.find((r) => r.type === 'duplicate' && r.identifier === card.duplicateOf) ?? null)
    : null;
  const dupCard = card.duplicateOf ? d.issues.find((c) => c.identifier === card.duplicateOf) : undefined;
  const parent = d.issues.find((c) => c.id === card.parent);
  const parentRef = whole?.parentRef ?? null;
  const plans = [cycleLine(card), card.milestone?.name ?? ''].filter(Boolean);
  const agentBox = card.assignee?.kind === 'agent' || !!card.stage || (d.board.pipeline.on && canEdit && !!myAgent(d));
  const assigneeName = card.assignee
    ? card.assigneeName || (card.assignee.kind === 'agent' ? card.assignee.agent : '')
    : (card.linearAssignee?.name ?? '');
  const open = (k: PickKind | 'parent') =>
    canEdit
      ? () => {
          setKind(k as PickKind);
        }
      : undefined;
  // each property once, for a phone's chips and a desktop's rail: its icon, its value, whether it is unset
  const labelDots = card.labels
    .slice(0, 3)
    .map((l) => <LabelDot key={l} color={d.labels.find((x) => x.name === l)?.color || 'currentColor'} />);
  const props: { kind: PropKind; name: string; icon: ReactNode; value: string; empty: boolean }[] = [
    {
      kind: 'status',
      name: 'Status',
      icon: <StatusMark status={status} decorative />,
      value: status?.name ?? 'Status',
      empty: !status,
    },
    {
      kind: 'priority',
      name: 'Priority',
      icon: <PriorityIcon priority={card.priority} label={PRIORITY_LABEL[card.priority]} decorative />,
      value: card.priority ? PRIORITY_LABEL[card.priority] : 'Priority',
      empty: !card.priority,
    },
    {
      kind: 'assignee',
      name: 'Assignee',
      icon: card.assignee ? actorMark(card.assignee, assigneeName, true) : <Icon name="person" />,
      value: assigneeName ? (card.assignee?.kind === 'agent' ? `${assigneeName} · Agent` : assigneeName) : 'Assignee',
      empty: !assigneeName,
    },
    {
      kind: 'labels',
      name: 'Labels',
      icon: labelDots.length ? labelDots : <Icon name="tag" />,
      value:
        card.labels.length === 1
          ? (card.labels[0] ?? '')
          : card.labels.length
            ? plural(card.labels.length, 'label')
            : 'Labels',
      empty: !card.labels.length,
    },
    ...(d.scale.length > 0
      ? [
          {
            kind: 'estimate' as const,
            name: 'Estimate',
            icon: <Icon name="hash" />,
            value: card.estimate === null ? 'Estimate' : estimateLabel(d, card.estimate),
            empty: card.estimate === null,
          },
        ]
      : []),
    {
      kind: 'due',
      name: 'Due',
      icon: <Icon name="calendar" />,
      value: card.due ? dayMonth(card.due) : 'Due date',
      empty: !card.due,
    },
    {
      kind: 'parent',
      name: 'Parent',
      icon: <Icon name="library" />,
      value: parent ? `Under ${parent.identifier}` : parentRef ? `Under ${parentRef.identifier}` : 'Parent issue',
      empty: !parent && !parentRef,
    },
    ...(d.projects.length > 0
      ? [
          {
            kind: 'project' as const,
            name: 'Project',
            icon: <Icon name="folder" />,
            value: d.projects.find((p) => p.id === card.project)?.name ?? 'Project',
            empty: !card.project,
          },
        ]
      : []),
  ];
  // a viewer sees only what is set
  const shownProps = canEdit ? props : props.filter((p) => !p.empty);
  const statusFor = openStatus(d, card);
  const addSubIssue = () => {
    create({ parent: card.id, status: statusFor });
  };
  // a phone's "+": what is not set yet, and the parts that have no section while empty
  const adds: RowAction[] = [
    ...props
      .filter((p) => p.empty)
      .map((p) => ({
        label: p.kind === 'parent' ? 'Parent issue' : p.name === 'Due' ? 'Due date' : p.name,
        icon: PROP_GLYPH[p.kind],
        onSelect: () => open(p.kind)?.(),
      })),
    { label: 'Sub-issue', icon: 'plus', onSelect: addSubIssue },
    ...RELATION_KINDS.map((k) => ({
      label: `${RELATION_LABEL[k]}…`,
      icon: 'link',
      onSelect: () => {
        setRelation(k);
      },
    })),
    {
      label: 'Link',
      icon: 'external',
      onSelect: () => {
        setAddingLink(true);
      },
    },
  ];

  return (
    <Screen
      inline
      title={card.identifier}
      back={back}
      actions={
        whole ? (
          <BarButton icon="bell" label={subscribed ? 'Unsubscribe' : 'Subscribe'} onClick={() => void subscribe()} />
        ) : undefined
      }
      menu={more}
    >
      <IssueLayout
        rail={
          wide && (
            <>
              {card.pr && (
                <RailGroup label="Pull request">
                  <RailRow
                    name="Pull request"
                    icon={<Icon name="branch" />}
                    onPress={() => {
                      if (card.pr) openOutside(card.pr.url);
                    }}
                  >
                    {`#${card.pr.number} · ${card.pr.repo}`}
                  </RailRow>
                </RailGroup>
              )}
              <RailGroup label="Issue properties">
                {shownProps.map((p) =>
                  p.kind === 'labels' && card.labels.length ? (
                    <RailRow key={p.kind} name={p.name} wrap onPress={open(p.kind)}>
                      {card.labels.map((l) => (
                        <LabelPill
                          key={l}
                          name={l}
                          color={d.labels.find((x) => x.name === l)?.color || 'currentColor'}
                        />
                      ))}
                    </RailRow>
                  ) : (
                    <RailRow key={p.kind} name={p.name} icon={p.icon} empty={p.empty} onPress={open(p.kind)}>
                      {p.value}
                    </RailRow>
                  ),
                )}
                {plans.map((p) => (
                  <RailRow key={p} name="Cycle" icon={<Icon name="clock" />}>
                    {p}
                  </RailRow>
                ))}
              </RailGroup>
            </>
          )
        }
      >
        <IssueHead>
          <IssueTitle
            title={card.title}
            onSave={canEdit && wide ? (title) => edit({ title }) : undefined}
            onOpen={
              canEdit && !wide
                ? () => {
                    setEditing('title');
                  }
                : undefined
            }
          />
          {!wide && (
            <ChipRow label="Properties" bleed>
              {props
                .filter((p) => !p.empty)
                .map((p) => (
                  <SheetChip key={p.kind} icon={p.icon} label={`${p.name}: ${p.value}`} onPress={open(p.kind)}>
                    {p.value}
                  </SheetChip>
                ))}
              {canEdit && <AddChip label="Add to the issue" actions={adds} />}
            </ChipRow>
          )}
          {parent && (
            <Group>
              <Row
                icon={<StatusMark status={d.statuses.find((s) => s.id === parent.status)} />}
                title={parent.title}
                detail={`Parent · ${parent.identifier}`}
                chevron
                render={page(`/docket/${parent.identifier}`)}
              />
            </Group>
          )}
          {!parent && parentRef && (
            <Group>
              <Row
                icon={<GlyphTile icon="link" />}
                title={parentRef.identifier}
                detail="Parent, in Linear"
                chevron
                render={link(parentRef.url)}
              />
            </Group>
          )}
          {card.duplicateOf && (
            <Group>
              <Row
                icon={<GlyphTile icon="copy" />}
                title={`Duplicate of ${card.duplicateOf}`}
                detail={dupCard?.title ?? duplicate?.title}
                chevron
                render={
                  dupCard ? page(`/docket/${dupCard.identifier}`) : duplicate?.url ? link(duplicate.url) : undefined
                }
              />
            </Group>
          )}
        </IssueHead>
        {whole && (
          <Stack gap="none" label="Description">
            {editing === 'body' && wide ? (
              <Description
                d={d}
                body={description}
                upload={upload}
                onDone={() => {
                  setEditing(null);
                }}
                onSave={(body) => edit({ body })}
              />
            ) : (
              <>
                <Prose
                  text={description}
                  board={d.board.id}
                  mentions={mentionsOf(d)}
                  empty="Add a description…"
                  onEdit={
                    canEdit
                      ? () => {
                          setEditing('body');
                        }
                      : undefined
                  }
                  onToggleTask={canEdit ? (n) => edit({ body: toggleTask(description, n) }) : undefined}
                />
                {canEdit && wide && description.trim() && (
                  <Inline>
                    <Button
                      variant="plain"
                      size="sm"
                      onClick={() => {
                        setEditing('body');
                      }}
                    >
                      <Icon name="edit" />
                      Edit the description
                    </Button>
                  </Inline>
                )}
              </>
            )}
          </Stack>
        )}
        {/* what waits on the viewer, then the run it is part of */}
        {card.ask && <Decision card={card} d={d} act={act} />}
        <Jobs card={card} d={d} whole={whole} act={act} />
        {card.chat ? <ChatPanel card={card} /> : agentBox && <Agent card={card} d={d} canEdit={canEdit} act={act} />}
        <SubIssues card={card} d={d} whole={whole} canEdit={canEdit} act={act} onAdd={addSubIssue} />
        <Relations
          card={card}
          d={d}
          whole={whole}
          canEdit={canEdit}
          act={act}
          adding={relation}
          onAdding={setRelation}
        />
        <Links
          card={card}
          whole={whole}
          canEdit={canEdit}
          adding={addingLink}
          onAdded={() => {
            setAddingLink(false);
          }}
          act={act}
        />
        <Activity
          card={card}
          d={d}
          whole={whole}
          act={act}
          subscribed={subscribed}
          onSubscribe={whole ? subscribe : undefined}
        />
      </IssueLayout>
      {canEdit && !wide && whole && editing && (
        <EditSheet
          d={d}
          title={card.title}
          body={description}
          focus={editing}
          upload={upload}
          onSave={edit}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}
      {canEdit && (
        <>
          <PropSheet
            d={d}
            kind={kind === ('parent' as PickKind) ? null : kind}
            cards={[card]}
            boards={boards}
            onChange={(values) => {
              if (values.status && values.status !== card.status) void change(values);
              else if (!values.status) void change(values);
            }}
            onClose={() => {
              setKind(null);
            }}
            onOpen={setKind}
            onArchive={() => void archive()}
            onMove={(to) => {
              setMovingTo(to);
            }}
          />
          <IssuePick
            d={d}
            open={kind === ('parent' as PickKind)}
            title="Parent issue"
            value={card.parent}
            exclude={[card.id, ...(whole?.children ?? [])]}
            none="No parent"
            onClose={() => {
              setKind(null);
            }}
            onPick={(parentId) => void edit({ parent: parentId })}
          />
          <PickerSheet
            open={moving !== null}
            onOpenChange={(o) => {
              if (!o) setMoving(null);
            }}
            title="Move to board"
            placeholder="Move to board…"
            items={elsewhere.map((b) => ({
              value: b.key,
              label: b.name,
              icon: <BoardGlyph linear={b.linear} agents={b.agents} icon={b.kind === 'private' ? 'lock' : 'people'} />,
              group: b.kind === 'private' ? 'Private' : 'Team',
            }))}
            onPick={(key) => {
              setMovingTo(elsewhere.find((b) => b.key === key) ?? null);
            }}
          />
          <MoveIssues
            d={d}
            cards={[card]}
            to={movingTo}
            onDone={(moved) => {
              setMovingTo(null);
              setMoving(null);
              if (moved) goBack(back.to);
            }}
          />
        </>
      )}
    </Screen>
  );
}

type PropKind = Exclude<PickKind, 'board' | 'more' | 'day'> | 'parent';

const PROP_GLYPH: Record<PropKind, string> = {
  status: 'check',
  priority: 'bolt',
  assignee: 'person',
  labels: 'tag',
  estimate: 'hash',
  due: 'calendar',
  parent: 'library',
  project: 'folder',
};

/** The description in its editor: saved when the editor is left or on Cmd+Enter, Escape drops the change. */
function Description({
  d,
  body,
  upload,
  onDone,
  onSave,
}: {
  d: DocketBoard;
  body: string;
  upload: Upload;
  onDone: () => void;
  onSave: (body: string) => unknown;
}) {
  const [value, setValue] = useState(body);
  const save = () => {
    if (value !== body) void onSave(value);
    onDone();
  };
  return (
    <Editor
      d={d}
      value={value}
      onChange={setValue}
      upload={upload}
      label="Description"
      placeholder="What it is, and what done looks like"
      hint="Saved when you leave it · Esc drops the change"
      size="doc"
      focusOnMount
      onSubmit={save}
      onCancel={onDone}
      onBlur={save}
    />
  );
}

const BUILD_OPTIONS = [
  { value: 'plan' as const, label: 'Model as planned' },
  { value: 'quick' as const, label: 'Quick model' },
  { value: 'standard' as const, label: 'Standard model' },
  { value: 'deep' as const, label: 'Strongest model' },
];

/** What the issue waits on its agent's owner for, decided right here by them (anyone else sees whom it waits on). A
 * merge's yes can be taken back for a few seconds. */
export function Decision({ card, d, act }: { card: DocketCard; d: DocketBoard; act: DocketAct }) {
  const a = card.ask;
  const now = useNow(1000);
  const { undoable } = useFeedback();
  const [state, setState] = useState<'waiting' | 'sending' | 'changing' | 'submitting' | 'failed' | 'other'>('waiting');
  const [error, setError] = useState('');
  const [build, setBuild] = useState<Tier | 'plan'>('plan');
  if (!a) return null;
  const words = ASK[a.kind];
  // a plan says who builds it only when there is a model to pick
  const sized = a.kind === 'plan' && a.text.includes(': built with ');
  const mine = a.to === d.me.email;
  const owner = d.members.find((m) => m.email === a.to)?.name ?? a.to;
  const agent = card.assignee?.kind === 'agent' ? card.assigneeName || card.assignee.agent : card.assigneeName;
  if (!mine)
    return (
      <Group header={`Waits on ${owner}`}>
        <Row icon={<GlyphTile icon="alert" tone="warn" />} title={words.title} wrap />
        {a.text && (
          <Disclosure summary="What it asks">
            <Markdown text={a.text} board={d.board.id} />
          </Disclosure>
        )}
      </Group>
    );
  if (a.kind === 'merge' && a.mergeAt > now)
    return (
      <Group header="Needs you">
        <Row
          icon={<GlyphTile icon="branch" tone="warn" />}
          title={`Merging in ${Math.max(1, Math.ceil((a.mergeAt - now) / SECOND_MS))} s`}
          trailing={
            <Button variant="gray" size="sm" onClick={() => void act('undo', { issue: card.id })}>
              Undo
            </Button>
          }
        />
      </Group>
    );
  const decide = (yes: boolean, text = '', strongest = false) => {
    setState(text ? 'submitting' : 'sending');
    const picked = yes && !text && build !== 'plan' ? { build } : {};
    const input = { issue: card.id, yes, text, ...(strongest ? { strongest } : {}), ...picked };
    void act('decide', input, { quiet: a.kind === 'merge' && yes, rethrow: true }).then(
      () => {
        setState('other');
        if (a.kind === 'merge' && yes)
          undoable(`Merging ${card.pr ? `#${card.pr.number}` : card.title}`, Date.now() + 6000, async () => {
            const r = await act('undo', { issue: card.id }, { quiet: true, rethrow: true });
            setState('waiting'); // the merge waits on them again
            return r?.message ?? 'Undone: nothing was merged.';
          });
      },
      (e: unknown) => {
        setError(errorText(e));
        setState('failed');
      },
    );
  };
  if (state === 'other') return null;
  return (
    <DecisionCard
      mark={<AgentMark name={agent || 'agent'} />}
      who={`${agent || 'Its agent'} · ${card.identifier}`}
      when={ago(a.at, now)}
      title={words.title}
      out={a.text}
      asks={a.kind === 'question'}
      anchor="ask"
      yes={words.yes}
      no={words.no}
      canChange={a.kind === 'plan'}
      longChange
      offersStrongest={a.kind === 'plan'}
      option={
        sized && <ChipMenu label="Model for the work" value={build} options={BUILD_OPTIONS} onChange={setBuild} />
      }
      label={a.kind === 'plan' ? 'Plan' : undefined}
      state={state}
      error={error}
      onSend={() => {
        decide(true);
      }}
      onDecline={() => {
        decide(false);
      }}
      onChange={() => {
        setState('changing');
      }}
      onCancelChange={() => {
        setState('waiting');
      }}
      onSubmitChange={(text, strongest) => {
        decide(a.kind === 'question', text, strongest);
      }}
      onRetry={() => {
        setState('waiting');
      }}
    />
  );
}

/** The calls about this issue that wait on another try or ran out of them, each with its reason; a failed one can be
 * sent again. */
function Jobs({
  card,
  d,
  whole,
  act,
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  act: DocketAct;
}) {
  const now = useNow(5000);
  const list = (whole?.jobs ?? d.jobs.filter((j) => j.issue === card.id).map((j) => j.job)).filter(
    (j) => j.state === 'retrying' || j.state === 'failed',
  );
  if (!list.length) return null;
  return (
    <Group header="Calls that did not go through">
      {list.map((j) => {
        const failed = j.state === 'failed';
        const next = j.nextTryAt ? Math.max(0, Math.round((j.nextTryAt - now) / SECOND_MS)) : null;
        return (
          <Row
            key={`${j.queue}/${j.id}`}
            icon={<GlyphTile icon={failed ? 'alert' : 'restart'} tone={failed ? 'bad' : 'warn'} />}
            // a failure's reason is in its title, which wraps where a detail line would cut it off
            title={failed ? `${couldNot(j)}${j.failedReason ? `: ${j.failedReason}` : ''}` : `Retrying: ${j.title}`}
            detail={
              failed ? undefined : `Try ${j.attempt + 1} of ${j.attempts}${next !== null ? `, in ${next} s` : ''}`
            }
            wrap
            trailing={
              failed ? (
                <Button variant="gray" size="sm" onClick={() => void act('retry-job', { issue: card.id, job: j.id })}>
                  Retry
                </Button>
              ) : undefined
            }
          />
        );
      })}
    </Group>
  );
}

/** The agent's work on it: Plan → Work → PR → Review → Merge, where its run stands, and Start and Stop for the agent's
 * owner. Merges run as the owner, after their OK. */
function Agent({ card, d, canEdit, act }: { card: DocketCard; d: DocketBoard; canEdit: boolean; act: DocketAct }) {
  const wide = useWide();
  const running = isRunning(card);
  const closed = isClosedType(d.statuses.find((s) => s.id === card.status)?.type ?? 'backlog');
  const agent = card.assignee?.kind === 'agent' ? card.assignee.agent : '';
  const owns = !!agent && d.me.agents.includes(agent);
  const mine = myAgent(d);
  const idle = agent
    ? owns
      ? d.board.pipeline.start === 'ask'
        ? 'Waits for your Start.'
        : 'Starts once it is in Ready.'
      : `${card.assigneeName || agent} starts once its owner says so.`
    : 'No agent on it.';
  const tone =
    card.waitsOn === 'you' ? 'waits' : card.stage === 'failed' || card.waitsOn === 'stuck' ? 'failed' : 'now';
  const stuckInQueue = card.stage === 'queued' && card.waitsOn === 'stuck';
  // the run's line above already says what a queued run waits for, or that it hasn't started
  const said = card.stage === 'queued' ? card.wait !== null || stuckInQueue : isRunning(card) && card.wait !== null;
  // a plan waiting for its OK is in the ask above, whole
  const note = said || card.ask?.kind === 'plan' ? '' : runNote(card);
  const long = note.length > NOTE_MAX;
  const notes = [
    long ? clipWords(oneLine(note), NOTE_MAX) : note,
    haltLine(card),
    card.linear.synced === 'error' ? 'Not synced with Linear.' : '',
  ].filter(Boolean);
  const pr = card.pr;
  const steps = stepsOf(card);
  const result = pr ? '' : card.result;
  const mentions = mentionsOf(d);
  // what waits on someone's hand, or went wrong, is never folded away
  const urgent = card.waitsOn === 'you' || card.waitsOn === 'stuck' || card.stage === 'failed';
  const actions = [
    canEdit && !agent && mine && (
      <Button
        key="assign"
        variant="gray"
        size="sm"
        onClick={() => void act('edit-issue', { issue: card.id, assignee: { kind: 'agent', agent: mine } })}
      >
        <Icon name="bot" />
        {`Assign to ${mine}`}
      </Button>
    ),
    // a failed or stopped run goes back to the chat that holds its plan (Start begins as if there were none)
    canEdit && owns && card.resume && (
      <Button key="resume" variant="gray" size="sm" onClick={() => void act('resume', { issue: card.id })}>
        <Icon name="restart" />
        {RESUME_LABEL[card.resume]}
      </Button>
    ),
    // a start it already asks for is answered in Needs you
    canEdit && owns && !running && !closed && d.board.pipeline.on && card.ask?.kind !== 'start' && (
      <Button key="start" variant="gray" size="sm" onClick={() => void act('start', { issue: card.id })}>
        <Icon name="play" />
        Start now
      </Button>
    ),
    // its agent never took it up: Start calls the agent again for the same run
    canEdit && owns && stuckInQueue && (
      <Button key="again" variant="gray" size="sm" onClick={() => void act('start', { issue: card.id })}>
        <Icon name="restart" />
        Try again
      </Button>
    ),
    canEdit && owns && running && (
      <Button key="stop" variant="gray" size="sm" onClick={() => void act('stop', { issue: card.id })}>
        <Icon name="pause" />
        Stop
      </Button>
    ),
    // a desktop's pull request sits atop the rail
    pr && !wide && (
      <Button
        key="pr"
        variant="gray"
        size="sm"
        onClick={() => {
          openOutside(pr.url);
        }}
      >
        <Icon name="branch" />
        {`Open #${pr.number}`}
      </Button>
    ),
    card.watcher && <MergedWork key="watch" card={card} />,
  ].filter(Boolean);
  // a phone shows the steps and the line that matters now, the rest behind Details
  const bad = (n: string) => n === 'Not synced with Linear.';
  const noted = (list: string[]) =>
    list.map((n) => (
      <Text key={n} variant="footnote" tone={bad(n) ? 'bad' : 'muted'}>
        {n}
      </Text>
    ));
  const always = wide || urgent;
  const open = noted(notes.filter((n) => always || bad(n)));
  const folded = noted(notes.filter((n) => !always && !bad(n)));
  const markdown = (text: string) => <Markdown text={text} board={d.board.id} mentions={mentions} compact />;
  const lines = [
    card.picked && card.stage && (
      <Text key="picked" variant="footnote" tone="muted">
        {card.picked}
      </Text>
    ),
    pr && !wide && <Text key="pr" variant="footnote" tone="muted">{`Pull request #${pr.number} · ${pr.repo}`}</Text>,
    result &&
      (wide && result.length > NOTE_MAX ? (
        <Stack key="result" gap="tight">
          <Text variant="footnote" tone="muted">
            {clipWords(oneLine(result), NOTE_MAX)}
          </Text>
          <Disclosure summary="Full result">{markdown(result)}</Disclosure>
        </Stack>
      ) : (
        <div key="result">{markdown(result)}</div>
      )),
    card.doneWhen.length > 0 && <DoneWhen key="done" criteria={card.doneWhen} board={d.board.id} mentions={mentions} />,
  ].filter(Boolean);
  const more = long && (wide ? <Disclosure summary="Details">{markdown(note)}</Disclosure> : markdown(note));
  // with no run yet, a phone says who is on it in one row: no steps, no card
  if (!wide && !card.stage && !card.watcher) {
    return (
      <AgentRow
        label="The agent's run"
        actions={actions.length ? actions : undefined}
        below={
          (open.length > 0 || lines.length > 0 || folded.length > 0 || more) && (
            <Stack gap="tight">
              {open}
              {(lines.length > 0 || folded.length > 0 || more) && (
                <Disclosure summary="Details">
                  <Stack gap="tight">
                    {lines}
                    {folded}
                    {more}
                  </Stack>
                </Disclosure>
              )}
            </Stack>
          )
        }
      >
        {card.waitsOn && <Waits card={card} />}
        <Text variant="subhead" tone="muted">
          {idle}
        </Text>
      </AgentRow>
    );
  }
  return (
    <AgentPanel label="The agent's run" actions={actions.length ? actions : undefined}>
      <RunSteps names={steps.names} at={steps.at} tone={tone} />
      <Stack gap="tight">
        <Inline gap="sm" wrap>
          {/* a chat being stopped, that would not stop, or a failed run, says so in its run line, not again here */}
          {!card.ask && card.stage !== 'failed' && card.halt?.state !== 'stuck' && !isHalting(card) && card.waitsOn && (
            <Waits card={card} />
          )}
          {card.stage ? (
            <RunLine card={card} />
          ) : (
            <Text variant="subhead" tone="muted">
              {idle}
            </Text>
          )}
        </Inline>
        {wide ? (
          <>
            {lines}
            {open}
            {more}
          </>
        ) : (
          <>
            {open}
            {(lines.length > 0 || folded.length > 0 || more) && (
              <Disclosure summary="Details">
                <Stack gap="tight">
                  {lines}
                  {folded}
                  {more}
                </Stack>
              </Disclosure>
            )}
          </>
        )}
      </Stack>
    </AgentPanel>
  );
}

/** A card a chat is doing itself: no run, so no steps and nothing to start or stop, only the way into the chat. */
function ChatPanel({ card }: { card: DocketCard }) {
  const openT3 = useOpenT3();
  return (
    <AgentPanel
      label="A chat is on it"
      actions={
        <Button variant="gray" size="sm" onClick={openT3(card.chat)}>
          <Icon name="chat" />
          Open chat
        </Button>
      }
    >
      <Text variant="subhead">A chat is on it.</Text>
      <Text variant="footnote" tone="muted">
        It keeps this card up to date as it goes.
      </Text>
    </AgentPanel>
  );
}

/** Its sub-issues with how many are done, and a row to add one. */
function SubIssues({
  card,
  d,
  whole,
  canEdit,
  act,
  onAdd,
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  canEdit: boolean;
  act: DocketAct;
  /** Opens the whole new-issue form for a sub-issue. */
  onAdd: () => void;
}) {
  const wide = useWide();
  const kids = (whole?.children ?? [])
    .map((id) => d.issues.find((c) => c.id === id))
    .filter((c): c is DocketCard => !!c);
  const done = kids.filter((k) => k.closed).length;
  const statusFor = openStatus(d, card);
  // a phone adds the first one from "+", not from an empty section
  if (!kids.length && !(wide && canEdit)) return null;
  return (
    <IssueSection
      title="Sub-issues"
      count={kids.length}
      done={done}
      // a desktop types one in the line below; More… opens the whole form
      action={
        canEdit && wide ? (
          <Button variant="plain" size="sm" onClick={onAdd}>
            More…
          </Button>
        ) : undefined
      }
    >
      {kids.length > 0 && (
        <Group>
          {kids.map((k) => (
            <Row
              key={k.id}
              icon={<StatusMark status={d.statuses.find((s) => s.id === k.status)} />}
              title={k.title}
              detail={k.identifier}
              chevron
              render={page(`/docket/${k.identifier}`)}
            />
          ))}
        </Group>
      )}
      {canEdit &&
        (wide ? (
          <FieldRow
            label="New sub-issue"
            placeholder="Add a sub-issue…"
            button="Add"
            onSubmit={async (title) =>
              !!(await act(
                'create-issue',
                { board: d.board.id, title, parent: card.id, ...(statusFor ? { status: statusFor } : {}) },
                { quiet: true },
              ))
            }
          />
        ) : (
          <Inline>
            <Button variant="plain" size="sm" onClick={onAdd}>
              <Icon name="plus" />
              Add sub-issue
            </Button>
          </Inline>
        ))}
    </IssueSection>
  );
}

/** Blocks, blocked by, related, duplicates: each a row that opens the other issue, with a way to remove it; adding
 * one asks for the kind, then the issue. */
function Relations({
  card,
  d,
  whole,
  canEdit,
  act,
  adding,
  onAdding,
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  canEdit: boolean;
  act: DocketAct;
  /** The kind being added: its issue is picked next. */
  adding: (typeof RELATION_KINDS)[number] | null;
  onAdding: (kind: (typeof RELATION_KINDS)[number] | null) => void;
}) {
  const wide = useWide();
  const relations = whole?.relations ?? [];
  const pick = canEdit && (
    <IssuePick
      d={d}
      open={adding !== null}
      title={adding ? `${RELATION_LABEL[adding]}…` : 'Relation'}
      value=""
      exclude={[card.id]}
      onClose={() => {
        onAdding(null);
      }}
      onPick={(to) => {
        if (adding && to) void act('relate', { issue: card.id, type: adding, to });
        onAdding(null);
      }}
    />
  );
  // a phone adds the first one from "+", not from an empty section
  if (!relations.length && !(wide && canEdit)) return pick;
  return (
    <IssueSection
      title="Relations"
      count={relations.length}
      action={
        canEdit ? (
          <RowMenu
            label="Add relation"
            icon="plus"
            text
            actions={RELATION_KINDS.map((k) => ({
              label: `${RELATION_LABEL[k]}…`,
              onSelect: () => {
                onAdding(k);
              },
            }))}
          />
        ) : undefined
      }
    >
      {relations.length > 0 && (
        <Group>
          {relations.map((r) => {
            const c = r.issue ? d.issues.find((x) => x.id === r.issue) : undefined;
            const remove = canEdit
              ? [
                  {
                    label: 'Remove',
                    icon: 'close',
                    danger: true,
                    onSelect: () => void act('unrelate', { issue: card.id, relation: r.id }),
                  },
                ]
              : [];
            return (
              <Row
                key={r.id}
                icon={c ? <StatusMark status={d.statuses.find((s) => s.id === c.status)} /> : <GlyphTile icon="link" />}
                title={c?.title ?? r.title}
                detail={`${RELATION_LABEL[r.type]} · ${r.identifier}${c ? '' : ` · ${r.state}`}`}
                render={c ? page(`/docket/${c.identifier}`) : r.url ? link(r.url) : undefined}
                accessory={remove.length ? <RowMenu label={`More for ${r.identifier}`} actions={remove} /> : undefined}
              />
            );
          })}
        </Group>
      )}
      {pick}
    </IssueSection>
  );
}

/** Its pull requests and other links, each opening in a new tab; a row takes a new address. */
function Links({
  card,
  whole,
  canEdit,
  adding,
  onAdded,
  act,
}: {
  card: DocketCard;
  whole: DocketIssue | undefined;
  canEdit: boolean;
  /** Add link… was picked in the bar's menu: a line takes the address. */
  adding: boolean;
  onAdded: () => void;
  act: DocketAct;
}) {
  const openT3 = useOpenT3();
  // the chat on it has its own panel above
  const links = (whole?.links ?? []).filter((l) => l.url !== card.chat);
  if (!links.length && !(canEdit && adding)) return null;
  return (
    <IssueSection title="Links" count={links.length}>
      {links.length > 0 && (
        <Group>
          {links.map((l) => (
            <Row
              key={l.id}
              icon={<GlyphTile icon={l.pr ? 'branch' : 'link'} />}
              title={l.title || (l.pr ? `${l.pr.repo}#${l.pr.number}` : l.url)}
              detail={l.pr?.state}
              render={isT3Link(l.url) ? press(openT3(l.url)) : link(l.url)}
              accessory={
                canEdit ? (
                  <RowMenu
                    label={`More for ${l.title || l.url}`}
                    actions={[
                      {
                        label: 'Remove',
                        icon: 'close',
                        danger: true,
                        onSelect: () => void act('remove-link', { issue: card.id, link: l.id }),
                      },
                    ]}
                  />
                ) : undefined
              }
            />
          ))}
        </Group>
      )}
      {canEdit && adding && (
        <FieldRow
          label="Add a link"
          placeholder="https://…"
          button="Add"
          onSubmit={async (url) => {
            const added = !!(await act('add-link', { issue: card.id, url }));
            if (added) onAdded();
            return added;
          }}
        />
      )}
    </IssueSection>
  );
}
