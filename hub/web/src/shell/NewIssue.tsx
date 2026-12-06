import { useCallback, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useDocketAct, useDocketBoard, useDocketBoards, useDocketUpload } from '../api/docket';
import type { DocketActor, DocketBoard, DocketCard, DocketPriority } from '../api/types';
import {
  actorKey,
  bulkShown,
  estimateLabel,
  isClosedType,
  myAgent,
  PRIORITY_LABEL,
  type BulkValues,
  type IssuePreset,
} from '../lib/docket';
import { isUploading } from '../lib/editing';
import { dayMonth } from '../lib/format';
import {
  BarButton,
  ChipMenu,
  ConfirmDialog,
  Editor,
  FORMAT_KEYS,
  FormSheet,
  Icon,
  Inline,
  KeyboardToolbar,
  LabelDot,
  PriorityIcon,
  say,
  SheetChip,
  StatusMark,
  TitleField,
  ToggleChip,
  type EditorHandle,
  type Upload,
} from '../ds';
import { actorMark, IssuePick, PropSheet, type PickKind } from '../screens/docket/picks';

// A new issue as Linear's app writes one: a title, a description with its format keys, and the issue's properties as
// chips riding above the keyboard, each opening its sheet. A chip shows once its property is set; More shows them all.

const NEW_BOARD = '\u0000new';

const firstOpen = (d: DocketBoard) =>
  (d.statuses.find((s) => s.role === 'backlog') ?? d.statuses.find((s) => !isClosedType(s.type)))?.id ?? '';
const linearOn = (d: DocketBoard) => d.board.linear.state !== 'off' && !!d.board.linear.team;

interface Draft {
  status: string;
  priority: DocketPriority;
  assignee: DocketActor | null;
  labels: string[];
  estimate: number | null;
  due: string;
  project: string;
  parent: string;
}

const startDraft = (d: DocketBoard | undefined, preset: IssuePreset): Draft => ({
  status: preset.status ?? (d ? firstOpen(d) : ''),
  priority: preset.priority ?? 0,
  assignee: null,
  labels: preset.labels ?? [],
  estimate: null,
  due: '',
  project: preset.project ?? '',
  parent: preset.parent ?? '',
});

/** The draft as a card, so the board's property sheets read and change it as they do an issue. */
const draftCard = (d: DocketBoard, x: Draft): DocketCard => ({
  id: '\u0000draft',
  board: d.board.id,
  identifier: '',
  number: 0,
  title: '',
  status: x.status,
  position: 0,
  priority: x.priority,
  labels: x.labels,
  project: x.project,
  assignee: x.assignee,
  assigneeName: '',
  linearAssignee: null,
  mine: false,
  estimate: x.estimate,
  due: x.due,
  parent: x.parent,
  children: [0, 0],
  comments: 0,
  blocked: false,
  waitingOn: [],
  closed: false,
  duplicateOf: '',
  cycle: null,
  milestone: null,
  links: 0,
  creator: { kind: 'person', email: d.me.email },
  stage: null,
  halt: null,
  ask: null,
  pr: null,
  note: '',
  picked: '',
  waitsOn: '',
  linear: { key: '', url: '', synced: '' },
  archived: false,
  created: 0,
  updated: 0,
  entered: 0,
});

/** The new-issue sheet, opened from anywhere with what it starts with (`preset`): a column's status, a parent, a
 * title typed in the palette, the board it goes on. */
export function NewIssue({
  open,
  preset,
  onOpenChange,
}: {
  open: boolean;
  preset: IssuePreset;
  onOpenChange: (open: boolean) => void;
}) {
  // a new form each time it opens, from its preset
  const [round, setRound] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setRound((n) => n + 1);
  }
  return <Form key={round} open={open} preset={preset} onOpenChange={onOpenChange} />;
}

function Form({ open, preset, onOpenChange }: { open: boolean; preset: IssuePreset; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate();
  const boards = (useDocketBoards().data?.boards ?? []).filter((b) => b.role !== 'viewer');
  const [boardKey, setBoardKey] = useState(preset.board ?? '');
  const key = boardKey || boards[0]?.key || '';
  const d = useDocketBoard(open ? key : '').data;
  const act = useDocketAct(key);
  const up = useDocketUpload(key);
  // a file for the new issue goes on its board; the issue it is in comes with the create
  const upload = useCallback<Upload>((file, onProgress) => up(file, undefined, onProgress), [up]);
  const [title, setTitle] = useState(preset.title ?? '');
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState<Draft>(() => startDraft(d, preset));
  const [linear, setLinear] = useState(true);
  const [more, setMore] = useState(false);
  const [every, setEvery] = useState(false);
  const [kind, setKind] = useState<PickKind | 'parent' | null>(null);
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState(false);
  const editor = useRef<EditorHandle>(null);
  // the board it opened on takes the preset; another board has its own statuses, people and issues, so it starts over
  const [shown, setShown] = useState('');
  if (d && d.board.key !== shown) {
    const first = !shown;
    setShown(d.board.key);
    setDraft((x) => (first ? { ...x, status: x.status || firstOpen(d) } : startDraft(d, {})));
  }
  const switching = !d || d.board.key !== key;
  const card = d ? draftCard(d, draft) : null;
  const agent = d ? myAgent(d) : '';
  const agentName = d?.assignable.find((a) => a.assignee.kind === 'agent' && a.assignee.agent === agent)?.name || agent;
  const handed = draft.assignee?.kind === 'agent' && draft.assignee.agent === agent && !draft.assignee.companion;
  const ready = d?.statuses.find((s) => s.role === 'ready')?.id;
  const backlog = d?.statuses.find((s) => s.role === 'backlog')?.id;
  // one tap hands it to the viewer's agent: Ready rather than Backlog, so it starts once made
  const handTo = (on: boolean) => {
    setDraft((x) => ({
      ...x,
      assignee: on ? { kind: 'agent', agent } : null,
      status: on && ready && x.status === backlog ? ready : !on && backlog && x.status === ready ? backlog : x.status,
    }));
  };
  const change = (values: BulkValues) => {
    if (!card) return;
    const [next] = bulkShown([card], [card.id], values, 0);
    if (next)
      setDraft((x) => ({
        ...x,
        status: next.status,
        priority: next.priority,
        assignee: next.assignee,
        labels: next.labels,
        estimate: next.estimate,
        due: next.due,
        project: next.project,
      }));
  };
  const typed = !!(title.trim() || body.trim());
  const close = () => {
    if (typed) setDiscard(true);
    else onOpenChange(false);
  };
  const submit = async () => {
    if (!d || !title.trim() || busy || switching || isUploading(body)) return;
    setBusy(true);
    const reply = await act(
      'create-issue',
      { board: d.board.id, title: title.trim(), body, ...draft, linear: linearOn(d) && linear },
      { quiet: true },
    );
    setBusy(false);
    if (!reply) return;
    const made = reply.issue;
    if (made)
      say(`${made.identifier} created`, {
        action: { label: 'Open', run: () => void navigate(`/docket/${made.identifier}`) },
        undo: async () => {
          await act('archive-issue', { issue: made.id }, { quiet: true, rethrow: true });
          return `${made.identifier} is gone.`;
        },
      });
    if (more) {
      setTitle('');
      setBody('');
    } else onOpenChange(false);
  };
  const status = d?.statuses.find((s) => s.id === draft.status);
  const set = {
    status: !!d && draft.status !== (preset.status ?? firstOpen(d)),
    assignee: draft.assignee !== null && !handed,
    priority: draft.priority !== 0,
    estimate: draft.estimate !== null,
    labels: draft.labels.length > 0,
    project: !!draft.project,
    due: !!draft.due,
    parent: !!draft.parent,
  };
  const parent = d?.issues.find((c) => c.id === draft.parent);
  const assigneeName = d?.assignable.find((a) => actorKey(a.assignee) === actorKey(draft.assignee))?.name ?? '';

  return (
    <>
      <FormSheet
        open={open}
        onOpenChange={(o) => {
          if (o) onOpenChange(true);
          else close();
        }}
        title="New issue"
        submit="Create"
        canSubmit={!!title.trim() && !switching && !isUploading(body)}
        busy={busy}
        onSubmit={() => void submit()}
        onCancel={close}
      >
        <TitleField
          aria-label="Title"
          placeholder="Issue title"
          enterKeyHint="next"
          spellCheck
          value={title}
          onChange={(e) => {
            setTitle(e.target.value.replace(/\n/g, ' '));
          }}
          onKeyDown={(e) => {
            // Enter goes on to the description, Cmd+Enter creates it, as in Linear
            if (e.key !== 'Enter') return;
            e.preventDefault();
            if (e.metaKey || e.ctrlKey) void submit();
            else editor.current?.focus();
          }}
        />
        {d && (
          <Editor
            d={d}
            value={body}
            onChange={setBody}
            label="Description"
            placeholder="Add a description…"
            size="sheet"
            bare
            plain
            handle={editor}
            upload={upload}
            onSubmit={() => void submit()}
          />
        )}
        <KeyboardToolbar aria-label="Properties and formatting" always>
          {/* one line of chips and keys, the bar scrolling sideways, as Linear's does */}
          <Inline gap="sm">
            {boards.length > 0 && (
              <ChipMenu
                label="Board"
                icon="board"
                value={key}
                options={[...boards.map((b) => ({ value: b.key, label: b.name })), { value: NEW_BOARD, label: 'New board…' }]}
                onChange={(v) => {
                  if (v !== NEW_BOARD) setBoardKey(v);
                  else {
                    onOpenChange(false);
                    void navigate('/docket?new=board');
                  }
                }}
              />
            )}
            {agent && (
              <ToggleChip icon="bot" on={handed} onChange={handTo}>
                {`Hand to ${agentName}`}
              </ToggleChip>
            )}
            {d && (every || set.status) && (
              <SheetChip
                icon={<StatusMark status={status} decorative />}
                onPress={() => {
                  setKind('status');
                }}
              >
                {status?.name ?? 'Status'}
              </SheetChip>
            )}
            {d && (every || set.assignee) && (
              <SheetChip
                icon={draft.assignee ? actorMark(draft.assignee, assigneeName) : <Icon name="person" />}
                onPress={() => {
                  setKind('assignee');
                }}
              >
                {assigneeName || 'Assignee'}
              </SheetChip>
            )}
            {(every || set.priority) && (
              <SheetChip
                icon={<PriorityIcon priority={draft.priority} label={PRIORITY_LABEL[draft.priority]} decorative />}
                onPress={() => {
                  setKind('priority');
                }}
              >
                {draft.priority ? PRIORITY_LABEL[draft.priority] : 'Priority'}
              </SheetChip>
            )}
            {d && d.scale.length > 0 && (every || set.estimate) && (
              <SheetChip
                icon={<Icon name="hash" />}
                onPress={() => {
                  setKind('estimate');
                }}
              >
                {draft.estimate === null ? 'Estimate' : estimateLabel(d, draft.estimate)}
              </SheetChip>
            )}
            {d && (every || set.labels) && (
              <SheetChip
                icon={
                  draft.labels[0] ? (
                    <LabelDot color={d.labels.find((l) => l.name === draft.labels[0])?.color || 'currentColor'} />
                  ) : (
                    <Icon name="tag" />
                  )
                }
                onPress={() => {
                  setKind('labels');
                }}
              >
                {draft.labels.length ? draft.labels.join(', ') : 'Labels'}
              </SheetChip>
            )}
            {d && ((every && d.projects.length > 0) || set.project) && (
              <SheetChip
                icon={<Icon name="folder" />}
                onPress={() => {
                  setKind('project');
                }}
              >
                {d.projects.find((p) => p.id === draft.project)?.name ?? 'Project'}
              </SheetChip>
            )}
            {(every || set.due) && (
              <SheetChip
                icon={<Icon name="calendar" />}
                onPress={() => {
                  setKind('due');
                }}
              >
                {draft.due ? dayMonth(draft.due) : 'Due date'}
              </SheetChip>
            )}
            {d && (every || set.parent) && (
              <SheetChip
                icon={<Icon name="library" />}
                onPress={() => {
                  setKind('parent');
                }}
              >
                {parent ? `Under ${parent.identifier}` : 'Parent'}
              </SheetChip>
            )}
            {d && every && linearOn(d) && (
              <ToggleChip icon="link" on={linear} onChange={setLinear}>
                Also in Linear
              </ToggleChip>
            )}
            <ToggleChip icon="more" on={every} onChange={setEvery}>
              More
            </ToggleChip>
            <ToggleChip icon="plus" on={more} onChange={setMore}>
              Create more
            </ToggleChip>
            {d && <BarButton icon="photo" label="Attach an image or a PDF" onClick={() => editor.current?.attach()} />}
            {FORMAT_KEYS.map((f) => (
              <BarButton key={f.value} icon={f.icon} label={f.label} onClick={() => editor.current?.format(f.value)} />
            ))}
          </Inline>
        </KeyboardToolbar>
      </FormSheet>
      {d && card && (
        <>
          <PropSheet
            d={d}
            kind={kind === 'parent' ? null : kind}
            cards={[card]}
            onChange={change}
            onClose={() => {
              setKind(null);
            }}
            onOpen={setKind}
            onArchive={() => undefined}
          />
          <IssuePick
            d={d}
            open={kind === 'parent'}
            title="Parent issue"
            value={draft.parent}
            exclude={[]}
            none="No parent"
            onClose={() => {
              setKind(null);
            }}
            onPick={(id) => {
              setDraft((x) => ({ ...x, parent: id }));
            }}
          />
        </>
      )}
      <ConfirmDialog
        open={discard}
        title="Discard this issue?"
        text="What you wrote is lost."
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        destructive
        onAnswer={(yes) => {
          setDiscard(false);
          if (yes) onOpenChange(false);
        }}
      />
    </>
  );
}
