import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ApiError } from '../../api/client';
import {
  useDocketAct,
  useDocketBoard,
  useDocketBoards,
  useDocketInbox,
  useDocketIssue,
  useDocketUpload,
  type DocketAct,
} from '../../api/docket';
import type { DocketAsk, DocketBoard, DocketCard, DocketComment, DocketIssue, DocketMentionRun } from '../../api/types';
import {
  bulkShown,
  findCard,
  haltLine,
  historyLine,
  isClosedType,
  isHalting,
  isRunning,
  myAgent,
  PRIORITY_LABEL,
  RELATION_KINDS,
  RELATION_LABEL,
  roleAtLeast,
  sec,
  STEPS,
  stepOf,
  type BulkValues,
  type IssuePreset,
  estimateLabel,
} from '../../lib/docket';
import { isUploading, toggleTask } from '../../lib/editing';
import { useFeedback } from '../../lib/feedback';
import { ago, dayMonth, plural } from '../../lib/format';
import { couldNot } from '../../lib/jobs';
import { useWide } from '../../lib/useMedia';
import { useNow } from '../../lib/useNow';
import {
  AgentMark,
  BarButton,
  Button,
  DecisionCard,
  Disclosure,
  Editor,
  EmptyState,
  GlyphTile,
  Group,
  Icon,
  Inline,
  LabelPill,
  link,
  Markdown,
  page,
  PersonMark,
  PickerSheet,
  PriorityIcon,
  Progress,
  press,
  Prose,
  RowMenu,
  RunLine,
  RunSteps,
  Row,
  Screen,
  SkeletonRows,
  Stack,
  StatusMark,
  Text,
  Thread,
  ThreadDim,
  ThreadFoot,
  ThreadGone,
  ThreadMark,
  ThreadName,
  ThreadReaction,
  ThreadRow,
  ThreadTag,
  TitleField,
  Waits,
  FieldRow,
  ChipMenu,
  PinnedComposer,
  say,
  type RowAction,
  type Upload,
} from '../../ds';
import { useShell } from '../../shell/context';
import { IssuePick, MoveIssues, moveTargets, PropSheet, type PickKind } from './picks';

// One issue whole, as Linear's app lays it out: its title and description edited in place, what waits on you, its
// properties as rows, the agent's run, its sub-issues, relations and links, and one activity of history and comment
// threads with a composer at its foot. A viewer reads it all and comments; the rest stays still.

const ASK: Record<DocketAsk['kind'], { title: string; yes: string; no: string }> = {
  plan: { title: 'The plan waits for your OK', yes: 'Approve the plan', no: 'Not this plan' },
  merge: { title: 'Ready to merge', yes: 'Merge', no: 'Not yet' },
  start: { title: 'Start it?', yes: 'Start', no: 'Not now' },
  stop: { title: 'Stop the run?', yes: 'Stop it', no: 'Keep going' },
  question: { title: 'A question for you', yes: 'Answer', no: 'Skip' },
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

/** A file put on the issue's board from one of its editors, and linked to the issue (on a board synced with Linear). */
function useIssueUpload(d: DocketBoard, card: DocketCard): Upload {
  const up = useDocketUpload(d.board.key);
  return useCallback<Upload>((file, onProgress) => up(file, card.id, onProgress), [up, card.id]);
}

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
      <Screen title={upper} back={back}>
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
  const navigate = useNavigate();
  const { confirm, undoable } = useFeedback();
  const { newIssue } = useShell();
  const boards = useDocketBoards().data?.boards ?? [];
  const canEdit = roleAtLeast(d.board.role, 'member');
  const [kind, setKind] = useState<PickKind | null>(null);
  const [editing, setEditing] = useState(false);
  const [moving, setMoving] = useState<DocketCard[] | null>(null);
  const [movingTo, setMovingTo] = useState<Parameters<typeof MoveIssues>[0]['to']>(null);
  const status = d.statuses.find((s) => s.id === card.status);
  const subscribed = whole?.issue.subscribed ?? false;
  const edit = (values: Record<string, unknown>) =>
    act(
      'edit-issue',
      { issue: card.id, ...values },
      { shown: (x) => ({ ...x, issues: x.issues.map((c) => (c.id === card.id ? { ...c, ...values } : c)) }), quiet: true },
    );
  const change = (values: BulkValues) =>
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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || dialogOpen() || !canEdit) return;
      const k = KEYS[e.key];
      if (e.key === 'e') {
        e.preventDefault();
        setEditing(true);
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
    void navigate(back.to);
    undoable(`Archived ${card.identifier}.`, Date.now() + 6000, async () => {
      await act('unarchive-issue', { issue: card.id }, { quiet: true, rethrow: true });
      return `${card.identifier} is back.`;
    });
  };
  const subscribe = () => act('subscribe', { issue: card.id, on: !subscribed });
  const elsewhere = moveTargets(boards, d.board.key);
  const more: RowAction[] = [
    { label: 'Copy link', icon: 'link', onSelect: () => void copy() },
    ...(card.linear.url
      ? [{ label: 'Open in Linear', icon: 'external', onSelect: () => window.open(card.linear.url, '_blank', 'noopener') }]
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
  const prop = (k: PickKind) =>
    canEdit
      ? {
          chevron: true,
          render: press(() => {
            setKind(k);
          }),
        }
      : {};

  return (
    <Screen
      title={card.identifier}
      back={back}
      status={
        <>
          {/* a run's stage says where it is ("In review"); its status would say it again */}
          {status && !card.stage && <span>{status.name}</span>}
          <Waits card={card} />
          {card.stage && <RunLine card={card} />}
        </>
      }
      actions={
        whole ? (
          <BarButton icon="bell" label={subscribed ? 'Unsubscribe' : 'Subscribe'} onClick={() => void subscribe()} />
        ) : undefined
      }
      menu={more}
    >
      <Stack gap="tight" label="Title">
        {canEdit ? (
          <EditTitle key={card.title} title={card.title} onSave={(title) => edit({ title })} />
        ) : (
          <Text variant="title">{card.title}</Text>
        )}
        {(parent ?? parentRef) && (
          <Group>
            {parent ? (
              <Row
                icon={<StatusMark status={d.statuses.find((s) => s.id === parent.status)} />}
                title={parent.title}
                detail={`Parent · ${parent.identifier}`}
                chevron
                render={page(`/docket/${parent.identifier}`)}
              />
            ) : (
              parentRef && (
                <Row
                  icon={<GlyphTile icon="link" />}
                  title={parentRef.identifier}
                  detail="Parent, in Linear"
                  chevron
                  render={link(parentRef.url)}
                />
              )
            )}
          </Group>
        )}
        {card.duplicateOf && (
          <Group>
            <Row
              icon={<GlyphTile icon="copy" />}
              title={`Duplicate of ${card.duplicateOf}`}
              detail={dupCard?.title ?? duplicate?.title}
              chevron
              render={dupCard ? page(`/docket/${dupCard.identifier}`) : duplicate?.url ? link(duplicate.url) : undefined}
            />
          </Group>
        )}
      </Stack>
      {card.ask && <Decision card={card} d={d} act={act} />}
      <Stack gap="tight" label="Description">
        {whole &&
          (editing ? (
            <Description
              d={d}
              body={whole.issue.body}
              upload={upload}
              onDone={() => {
                setEditing(false);
              }}
              onSave={(body) => edit({ body })}
            />
          ) : (
            <Prose
              text={whole.issue.body}
              board={d.board.id}
              empty="Add a description…"
              onEdit={
                canEdit
                  ? () => {
                      setEditing(true);
                    }
                  : undefined
              }
              onToggleTask={canEdit ? (n) => edit({ body: toggleTask(whole.issue.body, n) }) : undefined}
            />
          ))}
      </Stack>
      <Group header="Properties">
        <Row icon={<StatusMark status={status} />} title="Status" value={status?.name ?? 'None'} {...prop('status')} />
        <Row
          icon={<PriorityIcon priority={card.priority} label={PRIORITY_LABEL[card.priority]} decorative />}
          title="Priority"
          value={PRIORITY_LABEL[card.priority]}
          {...prop('priority')}
        />
        <Row
          icon={
            card.assignee?.kind === 'agent' ? (
              <AgentMark name={assigneeName} size="small" />
            ) : (
              <PersonMark name={assigneeName || '?'} />
            )
          }
          title="Assignee"
          value={assigneeName || 'No one'}
          {...prop('assignee')}
        />
        <Row
          icon={<GlyphTile icon="tag" />}
          title="Labels"
          detail={
            card.labels.length ? (
              <Inline gap="sm" wrap>
                {card.labels.map((l) => (
                  <LabelPill key={l} name={l} color={d.labels.find((x) => x.name === l)?.color || 'currentColor'} />
                ))}
              </Inline>
            ) : undefined
          }
          value={card.labels.length ? undefined : 'None'}
          {...prop('labels')}
        />
        {d.scale.length > 0 && (
          <Row
            icon={<GlyphTile icon="hash" />}
            title="Estimate"
            value={card.estimate === null ? 'None' : estimateLabel(d, card.estimate)}
            {...prop('estimate')}
          />
        )}
        <Row icon={<GlyphTile icon="calendar" />} title="Due" value={card.due ? dayMonth(card.due) : 'None'} {...prop('due')} />
        {d.projects.length > 0 && (
          <Row
            icon={<GlyphTile icon="folder" />}
            title="Project"
            value={d.projects.find((p) => p.id === card.project)?.name ?? 'None'}
            {...prop('project')}
          />
        )}
        {canEdit && (
          <Row
            icon={<GlyphTile icon="library" />}
            title="Parent"
            value={parent?.identifier ?? 'None'}
            chevron
            render={press(() => {
              setKind('parent' as PickKind);
            })}
          />
        )}
        {plans.map((p) => (
          <Row key={p} icon={<GlyphTile icon="clock" />} title={p} />
        ))}
        {card.pr && (
          <Row
            icon={<GlyphTile icon="branch" />}
            title={`Pull request #${card.pr.number}`}
            detail={card.pr.repo}
            chevron
            render={link(card.pr.url)}
          />
        )}
      </Group>
      <Jobs card={card} d={d} whole={whole} act={act} />
      {agentBox && <Agent card={card} d={d} canEdit={canEdit} act={act} />}
      <SubIssues card={card} d={d} whole={whole} canEdit={canEdit} act={act} onCreate={create} />
      <Relations card={card} d={d} whole={whole} canEdit={canEdit} act={act} />
      <Links card={card} whole={whole} canEdit={canEdit} act={act} />
      <Activity card={card} d={d} whole={whole} act={act} subscribed={subscribed} onSubscribe={whole ? subscribe : undefined} />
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
              icon: <Icon name={b.kind === 'private' ? 'lock' : 'people'} />,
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
              if (moved) void navigate(back.to);
            }}
          />
        </>
      )}
    </Screen>
  );
}

/** The title, edited in place: saved when it loses focus or on Enter. */
function EditTitle({ title, onSave }: { title: string; onSave: (title: string) => unknown }) {
  const [value, setValue] = useState(title);
  const save = () => {
    const next = value.trim();
    if (next && next !== title) void onSave(next);
    else setValue(title);
  };
  return (
    <TitleField
      aria-label="Title"
      value={value}
      spellCheck
      onChange={(e) => {
        setValue(e.target.value.replace(/\n/g, ' '));
      }}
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

/** What the issue waits on its agent's owner for, decided right here by them (anyone else sees whom it waits on). A
 * merge's yes can be taken back for a few seconds. */
export function Decision({ card, d, act }: { card: DocketCard; d: DocketBoard; act: DocketAct }) {
  const a = card.ask;
  const now = useNow(1000);
  const { undoable } = useFeedback();
  const [state, setState] = useState<'waiting' | 'sending' | 'changing' | 'submitting' | 'failed' | 'other'>('waiting');
  const [error, setError] = useState('');
  if (!a) return null;
  const words = ASK[a.kind];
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
  if (a.kind === 'merge' && sec(a.mergeAt) > now)
    return (
      <Group header="Needs you">
        <Row
          icon={<GlyphTile icon="branch" tone="warn" />}
          title={`Merging in ${Math.max(1, Math.ceil(sec(a.mergeAt) - now))} s`}
          trailing={
            <Button variant="gray" size="sm" onClick={() => void act('undo', { issue: card.id })}>
              Undo
            </Button>
          }
        />
      </Group>
    );
  const decide = (yes: boolean, text = '') => {
    setState(text ? 'submitting' : 'sending');
    void act('decide', { issue: card.id, yes, text }, { quiet: a.kind === 'merge' && yes, rethrow: true }).then(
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
        setError(e instanceof Error ? e.message : String(e));
        setState('failed');
      },
    );
  };
  if (state === 'other') return null;
  return (
    <DecisionCard
      mark={<AgentMark name={agent || 'agent'} />}
      who={`${agent || 'Its agent'} · ${card.identifier}`}
      when={ago(a.at / 1000, now)}
      title={words.title}
      out={a.text}
      yes={words.yes}
      no={words.no}
      canChange={a.kind === 'plan' || a.kind === 'question'}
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
      onSubmitChange={(text) => {
        decide(a.kind === 'question', text);
      }}
      onRetry={() => {
        setState('waiting');
      }}
    />
  );
}

/** The calls about this issue that wait on another try or ran out of them, each with its reason; a failed one can be
 * sent again. */
function Jobs({ card, d, whole, act }: { card: DocketCard; d: DocketBoard; whole: DocketIssue | undefined; act: DocketAct }) {
  const now = useNow(5000);
  const list = (whole?.jobs ?? d.jobs.filter((j) => j.issue === card.id).map((j) => j.job)).filter(
    (j) => j.state === 'retrying' || j.state === 'failed',
  );
  if (!list.length) return null;
  return (
    <Group header="Calls that did not go through">
      {list.map((j) => {
        const failed = j.state === 'failed';
        const next = j.nextTryAt ? Math.max(0, Math.round(sec(j.nextTryAt) - now)) : null;
        return (
          <Row
            key={`${j.queue}/${j.id}`}
            icon={<GlyphTile icon={failed ? 'alert' : 'restart'} tone={failed ? 'bad' : 'warn'} />}
            // a failure's reason is in its title, which wraps where a detail line would cut it off
            title={failed ? `${couldNot(j)}${j.failedReason ? `: ${j.failedReason}` : ''}` : `Retrying: ${j.title}`}
            detail={failed ? undefined : `Try ${j.attempt + 1} of ${j.attempts}${next !== null ? `, in ${next} s` : ''}`}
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
  const tone = card.waitsOn === 'you' ? 'waits' : card.stage === 'failed' || card.waitsOn === 'stuck' ? 'failed' : 'now';
  return (
    <Group
      header="Agent"
      footer={
        [card.note, haltLine(card), card.linear.synced === 'error' ? 'Not synced with Linear.' : '']
          .filter(Boolean)
          .join(' · ') || undefined
      }
    >
      <Row title={<RunSteps names={STEPS} at={stepOf(card)} tone={tone} />} wrap />
      <Row
        icon={<GlyphTile icon="bot" tone={running ? 'info' : undefined} />}
        title={card.stage ? <RunLine card={card} /> : idle}
        detail={
          !card.ask && card.halt?.state !== 'stuck' && !isHalting(card) && card.waitsOn ? (
            <Waits card={card} />
          ) : card.picked && card.stage ? (
            card.picked
          ) : undefined
        }
        wrap
      />
      {canEdit && !agent && mine && (
        <Row
          variant="action"
          icon={<Icon name="bot" />}
          title={`Assign to ${mine}`}
          render={press(() => void act('edit-issue', { issue: card.id, assignee: { kind: 'agent', agent: mine } }))}
        />
      )}
      {/* a start it already asks for is answered in Needs you */}
      {canEdit && owns && !running && !closed && d.board.pipeline.on && card.ask?.kind !== 'start' && (
        <Row
          variant="action"
          icon={<Icon name="play" />}
          title="Start now"
          render={press(() => void act('start', { issue: card.id }))}
        />
      )}
      {canEdit && owns && running && (
        <Row
          variant="action"
          icon={<Icon name="pause" />}
          title="Stop"
          render={press(() => void act('stop', { issue: card.id }))}
        />
      )}
    </Group>
  );
}

/** Its sub-issues with how many are done, and a row to add one. */
function SubIssues({
  card,
  d,
  whole,
  canEdit,
  act,
  onCreate,
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  canEdit: boolean;
  act: DocketAct;
  onCreate: (preset: IssuePreset) => void;
}) {
  const kids = (whole?.children ?? []).map((id) => d.issues.find((c) => c.id === id)).filter((c): c is DocketCard => !!c);
  const done = kids.filter((k) => k.closed).length;
  const statusFor = openStatus(d, card);
  if (!canEdit && !kids.length) return null;
  return (
    <Group header={kids.length ? `Sub-issues · ${done}/${kids.length}` : 'Sub-issues'}>
      {kids.length > 0 && (
        <Row title={<Progress value={(100 * done) / kids.length} label={`${done} of ${kids.length} done`} />} />
      )}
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
      {canEdit && (
        <>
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
          <Row
            variant="action"
            icon={<Icon name="plus" />}
            title="New sub-issue with details…"
            render={press(() => {
              onCreate({ parent: card.id, status: statusFor });
            })}
          />
        </>
      )}
    </Group>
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
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  canEdit: boolean;
  act: DocketAct;
}) {
  const [relation, setRelation] = useState<(typeof RELATION_KINDS)[number] | null>(null);
  const relations = whole?.relations ?? [];
  if (!canEdit && !relations.length) return null;
  return (
    <Group header="Relations">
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
      {canEdit && (
        <Row
          icon={<GlyphTile icon="plus" />}
          title="Add a relation"
          trailing={
            <ChipMenu
              label="Kind"
              value={relation ?? ''}
              options={[
                { value: '', label: 'Pick a kind' },
                ...RELATION_KINDS.map((k) => ({ value: k, label: `${RELATION_LABEL[k]}…` })),
              ]}
              onChange={(k) => {
                setRelation(k === '' ? null : k);
              }}
            />
          }
        />
      )}
      {canEdit && (
        <IssuePick
          d={d}
          open={relation !== null}
          title={relation ? `${RELATION_LABEL[relation]}…` : 'Relation'}
          value=""
          exclude={[card.id]}
          onClose={() => {
            setRelation(null);
          }}
          onPick={(to) => {
            if (relation && to) void act('relate', { issue: card.id, type: relation, to });
            setRelation(null);
          }}
        />
      )}
    </Group>
  );
}

/** Its pull requests and other links, each opening in a new tab; a row takes a new address. */
function Links({
  card,
  whole,
  canEdit,
  act,
}: {
  card: DocketCard;
  whole: DocketIssue | undefined;
  canEdit: boolean;
  act: DocketAct;
}) {
  const links = whole?.links ?? [];
  if (!canEdit && !links.length) return null;
  return (
    <Group header="Links">
      {links.map((l) => (
        <Row
          key={l.id}
          icon={<GlyphTile icon={l.pr ? 'branch' : 'link'} />}
          title={l.title || (l.pr ? `${l.pr.repo}#${l.pr.number}` : l.url)}
          detail={l.pr?.state}
          render={link(l.url)}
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
      {canEdit && (
        <FieldRow
          label="Add a link"
          placeholder="https://…"
          button="Add"
          onSubmit={async (url) => !!(await act('add-link', { issue: card.id, url }))}
        />
      )}
    </Group>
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
      replies: whole.comments.filter((c) => c.parent === root.id).toSorted((a, b) => a.created - b.created),
      runs: whole.mentions.filter((r) => r.state !== 'answered' && rootOf.get(r.comment) === root.id),
    });
  return out.toSorted((a, b) => a.at - b.at);
}

/** Comments go up at once and come back with Docket's copy; a refused one is put back in the composer. When the refusal
 * is an @mentioned agent that can't read the board, its toast gives the agent access in one tap and sends the comment
 * again; `later` then clears the composer. */
function useComments(act: DocketAct, card: DocketCard, d: DocketBoard) {
  const issueRef = card.identifier;
  const send = async (body: string, parent = '', later?: () => void): Promise<boolean> => {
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
      resolved: 0,
      resolvedBy: '',
    };
    try {
      const reply = await act(
        'comment',
        { issue: card.id, body: c.body, id: c.id, ...(parent ? { parent } : {}) },
        { issue: { ref: issueRef, shown: (i) => ({ ...i, comments: [...i.comments, c] }) }, quiet: true, rethrow: true },
      );
      if (reply?.message.startsWith('Asked')) say(reply.message);
      return !!reply;
    } catch (e) {
      const offer = e instanceof ApiError ? e.offer : undefined;
      const why = e instanceof Error ? e.message : String(e);
      say(
        why,
        offer
          ? {
              bad: true,
              action: {
                label: `Give ${offer.name} access`,
                run: async () => {
                  const granted = await act(
                    'set-grant',
                    { board: offer.board, agent: offer.agent, level: offer.level },
                    { quiet: true },
                  );
                  if (granted && (await send(body, parent, later))) later?.();
                },
              },
            }
          : { bad: true },
      );
      return false;
    }
  };
  const patch = (id: string, change: (c: DocketComment) => DocketComment) => ({
    ref: issueRef,
    shown: (i: DocketIssue) => ({ ...i, comments: i.comments.map((c) => (c.id === id ? change(c) : c)) }),
  });
  return { send, patch };
}
type Comments = ReturnType<typeof useComments>;

function Activity({
  card,
  d,
  whole,
  act,
  subscribed,
  onSubscribe,
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  act: DocketAct;
  subscribed: boolean;
  onSubscribe?: () => unknown;
}) {
  const comments = useComments(act, card, d);
  const upload = useIssueUpload(d, card);
  const now = useNow(60_000);
  const wide = useWide();
  const entries = useMemo(() => (whole ? timeline(whole, d) : []), [whole, d]);
  const [draft, setDraft] = useState('');
  // a phone's composer, pinned at the foot, opens up while it has the focus
  const [opened, setOpened] = useState(false);
  const { pageFoot } = useShell();
  useEffect(() => {
    if (wide) return;
    pageFoot(opened ? 'open' : 'shut');
    return () => {
      pageFoot('none');
    };
  }, [wide, opened, pageFoot]);
  const send = async () => {
    const body = draft;
    if (!body.trim() || isUploading(body)) return;
    setDraft('');
    const sent = await comments.send(body, '', () => {
      setDraft((kept) => (kept === body ? '' : kept));
    });
    if (!sent) setDraft(body);
  };
  const editor = (pinned: boolean) => (
    <Editor
      d={d}
      value={draft}
      onChange={setDraft}
      upload={upload}
      label="Comment"
      placeholder="Leave a comment…"
      // a phone's pinned box has room for its keys and Comment on one line, not the hint
      hint={pinned ? undefined : '@ to mention someone'}
      onSubmit={send}
      {...(pinned
        ? {
            bare: true,
            size: opened ? ('short' as const) : ('line' as const),
            plain: !opened,
            onFocus: () => {
              setOpened(true);
            },
            onBlur: () => {
              setOpened(false);
            },
          }
        : {})}
      actions={
        <Button variant="filled" size="sm" disabled={!draft.trim() || isUploading(draft)} onClick={() => void send()}>
          Comment
        </Button>
      }
    />
  );
  return (
    <Stack gap="tight" label="Activity">
      <Inline justify="between">
        <Text variant="section">Activity</Text>
        {onSubscribe && (
          <Button variant="plain" size="sm" onClick={() => void onSubscribe()}>
            {subscribed ? 'Unsubscribe' : 'Subscribe'}
          </Button>
        )}
      </Inline>
      {entries.length > 0 && (
        <Thread label="History and comments">
          {entries.map((e) =>
            e.kind === 'log' ? (
              <ThreadRow key={e.key} gutter={<ThreadMark icon={e.icon} />} time={ago(sec(e.at), now)} label={e.text}>
                <ThreadDim>{e.text}</ThreadDim>
              </ThreadRow>
            ) : (
              <CommentThread key={e.key} d={d} card={card} entry={e} act={act} comments={comments} now={now} />
            ),
          )}
        </Thread>
      )}
      {wide ? (
        editor(false)
      ) : (
        <PinnedComposer
          label="Comment on the issue"
          trailing={
            !opened && draft.trim() && !isUploading(draft) ? (
              <Button variant="circle" aria-label="Send the comment" onClick={() => void send()}>
                <Icon name="send" />
              </Button>
            ) : undefined
          }
        >
          {editor(true)}
        </PinnedComposer>
      )}
    </Stack>
  );
}

const authorName = (d: DocketBoard, c: DocketComment) =>
  c.author.kind === 'person' && c.author.email === d.me.email ? 'You' : c.authorName;
const face = (d: DocketBoard, c: DocketComment) =>
  c.author.kind === 'agent' ? (
    <AgentMark name={c.authorName} size="small" />
  ) : (
    <PersonMark name={c.author.kind === 'person' && c.author.email === d.me.email ? d.me.name : c.authorName} />
  );

/** A companion (or an agent) asked by an @mention: thinking while it runs, then why it could not answer. */
function RunRow({ d, run, now }: { d: DocketBoard; run: DocketMentionRun; now: number }) {
  const live = run.state === 'queued' || run.state === 'started';
  const name =
    (run.companion ? d.companions.find((c) => c.agent === run.agent && c.handle === run.companion)?.name : '') ||
    run.companion ||
    run.agent;
  return (
    <ThreadRow nested first={false} gutter={<AgentMark name={name} size="small" />} time={ago(now, now)} label={name}>
      <ThreadDim>
        {live
          ? `${name} is ${run.state === 'queued' ? 'about to answer' : 'thinking'}…`
          : `${name} could not answer${run.reason ? `: ${run.reason}` : '.'}`}
      </ThreadDim>
    </ThreadRow>
  );
}

function CommentThread({
  d,
  card,
  entry,
  act,
  comments,
  now,
}: {
  d: DocketBoard;
  card: DocketCard;
  entry: Extract<Entry, { kind: 'thread' }>;
  act: DocketAct;
  comments: Comments;
  now: number;
}) {
  const [replying, setReplying] = useState(false);
  const [draft, setDraft] = useState('');
  const upload = useIssueUpload(d, card);
  // a resolved thread folds to one line, as in Linear; a tap opens it
  const [opened, setOpened] = useState(false);
  const { root } = entry;
  const resolved = root.resolved > 0;
  const send = async () => {
    const body = draft;
    if (!body.trim() || isUploading(body)) return;
    setDraft('');
    const sent = await comments.send(body, root.id, () => {
      setDraft((kept) => (kept === body ? '' : kept));
      setReplying(false);
    });
    if (!sent) setDraft(body);
    else setReplying(false);
  };
  const resolve = async (on: boolean) => {
    setOpened(false);
    await act(
      'resolve-thread',
      { comment: root.id, resolved: on },
      {
        quiet: true,
        issue: comments.patch(root.id, (x) => ({ ...x, resolved: on ? Date.now() : 0, resolvedBy: on ? d.me.name : '' })),
      },
    );
  };
  const name = authorName(d, root);
  if (resolved && !opened) {
    const said = root.deleted ? 'This comment was deleted.' : (root.body.split('\n').find((l) => l.trim()) ?? '');
    return (
      <ThreadRow
        gutter={<ThreadMark icon="check" />}
        head={
          <>
            <ThreadName>{name}</ThreadName>
            <ThreadTag>Resolved</ThreadTag>
            {entry.replies.length > 0 && <ThreadDim>{plural(entry.replies.length, 'reply', 'replies')}</ThreadDim>}
          </>
        }
        time={ago(sec(root.created), now)}
        label={`Resolved thread by ${name}`}
      >
        <ThreadDim>{said}</ThreadDim>
        <ThreadFoot>
          <Button
            variant="plain"
            size="sm"
            onClick={() => {
              setOpened(true);
            }}
          >
            Show the thread
          </Button>
        </ThreadFoot>
      </ThreadRow>
    );
  }
  const shared = { d, card, act, comments, now };
  return (
    <>
      <OneComment
        c={root}
        {...shared}
        onReply={() => {
          setReplying(true);
        }}
        onResolve={resolved ? undefined : () => void resolve(true)}
      />
      {entry.replies.map((r) => (
        <OneComment key={r.id} c={r} {...shared} nested />
      ))}
      {entry.runs.map((r) => (
        <RunRow key={r.id} d={d} run={r} now={now} />
      ))}
      {replying && (
        <ThreadRow nested first={false} time="" label="Reply">
          <Editor
            d={d}
            value={draft}
            onChange={setDraft}
            upload={upload}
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
                  variant="plain"
                  size="sm"
                  onClick={() => {
                    setReplying(false);
                  }}
                >
                  Cancel
                </Button>
                <Button variant="tinted" size="sm" disabled={!draft.trim() || isUploading(draft)} onClick={() => void send()}>
                  Reply
                </Button>
              </>
            }
          />
        </ThreadRow>
      )}
      {resolved && (
        <ThreadRow nested first={false} gutter={<ThreadMark icon="check" />} time="" label="Resolved">
          <ThreadDim>{`Resolved${root.resolvedBy ? ` by ${root.resolvedBy === d.me.name ? 'you' : root.resolvedBy}` : ''}`}</ThreadDim>
          <ThreadFoot>
            <Button
              variant="plain"
              size="sm"
              onClick={() => {
                setOpened(false);
              }}
            >
              Fold
            </Button>
            <Button variant="plain" size="sm" onClick={() => void resolve(false)}>
              Unresolve
            </Button>
          </ThreadFoot>
        </ThreadRow>
      )}
    </>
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

function OneComment({
  d,
  card,
  c,
  act,
  comments,
  now,
  nested,
  onReply,
  onResolve,
}: {
  d: DocketBoard;
  card: DocketCard;
  c: DocketComment;
  act: DocketAct;
  comments: Comments;
  now: number;
  nested?: boolean;
  onReply?: () => void;
  onResolve?: () => void;
}) {
  const { confirm } = useFeedback();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(c.body);
  const upload = useIssueUpload(d, card);
  const a = c.author;
  const mine = a.kind === 'person' && a.email === d.me.email;
  const name = authorName(d, c);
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
  const menu: RowAction[] = [
    ...(onResolve ? [{ label: 'Resolve thread', icon: 'check', onSelect: onResolve }] : []),
    ...(shareable && !c.deleted
      ? [{ label: 'Share to Linear', icon: 'send', onSelect: () => void act('share-comment', { comment: c.id }) }]
      : []),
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
          { label: 'Delete', icon: 'trash', danger: true, onSelect: () => void remove() },
        ]
      : []),
  ];
  return (
    <ThreadRow
      nested={nested}
      first={!nested}
      gutter={face(d, c)}
      head={
        <>
          <ThreadName>{name}</ThreadName>
          {a.kind === 'agent' && a.companion && <ThreadTag>Companion</ThreadTag>}
          {a.kind === 'linear' && <ThreadTag>Linear</ThreadTag>}
          {c.edited > 0 && !c.deleted && <ThreadDim>edited</ThreadDim>}
          {card.linear.key && !c.linear && a.kind !== 'linear' && <ThreadDim>Only in Docket</ThreadDim>}
        </>
      }
      time={ago(sec(c.created), now)}
      label={`Comment by ${name}`}
    >
      {c.deleted ? (
        <ThreadGone>This comment was deleted.</ThreadGone>
      ) : editing ? (
        <Editor
          d={d}
          value={value}
          onChange={setValue}
          upload={upload}
          label="Edit the comment"
          focusOnMount
          onSubmit={save}
          onCancel={() => {
            setEditing(false);
          }}
          actions={
            <>
              <Button
                variant="plain"
                size="sm"
                onClick={() => {
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
              <Button variant="tinted" size="sm" onClick={() => void save()}>
                Save
              </Button>
            </>
          }
        />
      ) : (
        <Markdown text={c.body} board={d.board.id} />
      )}
      {!c.deleted && !editing && (
        <ThreadFoot>
          {c.reactions.map((r) => (
            <ThreadReaction key={r.emoji} emoji={r.emoji} people={r.people} mine={r.mine} onPress={() => void react(r.emoji)} />
          ))}
          <RowMenu
            label="Add a reaction"
            icon="smile"
            actions={d.reactions.map((emoji) => ({ label: emoji, onSelect: () => void react(emoji) }))}
          />
          {onReply && (
            <Button variant="plain" size="sm" onClick={onReply}>
              Reply
            </Button>
          )}
          {menu.length > 0 && <RowMenu label={`More for the comment by ${name}`} actions={menu} />}
        </ThreadFoot>
      )}
    </ThreadRow>
  );
}
