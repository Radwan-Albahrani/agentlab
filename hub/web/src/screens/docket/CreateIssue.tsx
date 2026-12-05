import * as stylex from '@stylexjs/stylex';
import { useRef, useState, type KeyboardEvent } from 'react';
import { useDocketAct, useDocketBoard } from '../../api/docket';
import type { DocketActor, DocketBoard, DocketBoards, DocketCard, DocketPriority } from '../../api/types';
import { isClosedType, myAgent } from '../../lib/docket';
import { useFeedback } from '../../lib/feedback';
import { useWide } from '../../lib/useMedia';
import { colors, font, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { ChipRow, Dock, FormatBar, FullSheet } from '../../ui/Composer';
import { Switch } from '../../ui/controls';
import { Brand, Icon } from '../../ui/Icon';
import { TextArea } from '../../ui/inputs';
import { ToggleChip } from '../../ui/PickList';
import { Kbd } from '../../ui/text';
import { Editor, FORMAT_KEYS, type EditorHandle } from './Editor';
import {
  AssigneePicker,
  BoardPicker,
  DuePicker,
  EstimatePicker,
  IssuePicker,
  LabelPicker,
  PriorityPicker,
  ProjectPicker,
  StatusPicker,
} from './pickers';

const styles = stylex.create({
  // the title and description are the page; Cmd+Enter is heard as their keys bubble
  fields: { display: 'contents' },
  title: {
    // a textarea is a scroll box, so the sheet's column would squeeze it to nothing under a long description
    flexShrink: 0,
    width: '100%',
    minWidth: 0,
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: font.display,
    fontSize: text.xl,
    fontWeight: 650,
    lineHeight: 1.3,
    resize: 'none',
    fieldSizing: 'content',
    outline: 'none',
    '::placeholder': { color: colors.faint },
  },
  foot: {
    display: 'flex',
    alignItems: 'center',
    gap: space.lg,
    fontSize: text.sm,
    color: colors.muted,
    paddingBlockStart: space.xxs,
  },
  option: { display: 'inline-flex', alignItems: 'center', gap: space.xs },
  grow: { flexGrow: 1 },
  keys: { display: 'inline-flex', alignItems: 'center', gap: space.xxs, color: colors.faint, fontSize: text.xs },
});

/** What a new issue starts with: the column's status, the issue it goes under, a title already typed. */
export interface IssuePreset {
  status?: string;
  parent?: string;
  title?: string;
  priority?: DocketPriority;
  labels?: string[];
  project?: string;
}

/** A new issue as Linear's app writes one: the whole screen on a phone, a dialog on a desktop (`FullSheet`). Its
 * board pill puts it on any board the viewer can add to (a team's or their private one), or makes a new board. */
export function CreateIssue(p: {
  d: DocketBoard; // the board it opens on
  all: DocketBoards;
  open: boolean;
  preset: IssuePreset;
  onClose: () => void;
  onCreated?: (card: DocketCard, more: boolean) => void;
  onNewBoard?: (kind: 'team' | 'private') => void;
}) {
  // a new form each time it opens, from its preset
  const [round, setRound] = useState(0);
  const [wasOpen, setWasOpen] = useState(p.open);
  if (p.open !== wasOpen) {
    setWasOpen(p.open);
    if (p.open) setRound((n) => n + 1);
  }
  return <Form key={round} {...p} />;
}

const firstOpen = (d: DocketBoard) =>
  (d.statuses.find((s) => s.role === 'backlog') ?? d.statuses.find((s) => !isClosedType(s.type)))?.id ?? '';
const linearOn = (d: DocketBoard) => d.board.linear.state !== 'off' && !!d.board.linear.team;

function Form({
  d: here,
  all,
  open,
  preset,
  onClose,
  onCreated,
  onNewBoard,
}: {
  d: DocketBoard;
  all: DocketBoards;
  open: boolean;
  preset: IssuePreset;
  onClose: () => void;
  onCreated?: (card: DocketCard, more: boolean) => void;
  onNewBoard?: (kind: 'team' | 'private') => void;
}) {
  const wide = useWide();
  const { confirm } = useFeedback();
  const [boardKey, setBoardKey] = useState(here.board.key);
  const other = useDocketBoard(boardKey === here.board.key ? '' : boardKey);
  // the board picked, once it has loaded (the one it opened on until then)
  const d = boardKey === here.board.key ? here : (other.data ?? here);
  const act = useDocketAct(d.board.key);
  const [title, setTitle] = useState(preset.title ?? '');
  const [body, setBody] = useState('');
  const [status, setStatus] = useState(preset.status ?? firstOpen(here));
  const [priority, setPriority] = useState<DocketPriority>(preset.priority ?? 0);
  const [assignee, setAssignee] = useState<DocketActor | null>(null);
  const [labels, setLabels] = useState<string[]>(preset.labels ?? []);
  const [estimate, setEstimate] = useState<number | null>(null);
  const [due, setDue] = useState('');
  const [parent, setParent] = useState(preset.parent ?? '');
  const [project, setProject] = useState(preset.project ?? '');
  const [linear, setLinear] = useState(linearOn(here));
  const [more, setMore] = useState(false);
  // every property's chip, not just the set ones
  const [every, setEvery] = useState(false);
  const [busy, setBusy] = useState(false);
  // another board has its own statuses, people and issues: what was picked from this one goes
  const [shownBoard, setShownBoard] = useState(d.board.id);
  if (d.board.id !== shownBoard) {
    setShownBoard(d.board.id);
    setStatus(firstOpen(d));
    setAssignee(null);
    setEstimate(null);
    setParent('');
    setProject('');
    setLinear(linearOn(d));
  }
  const switching = boardKey !== d.board.key;
  // one tap hands it to the viewer's agent: theirs, and Ready rather than Backlog so it starts once made
  const agent = myAgent(d);
  const agentName = d.assignable.find((a) => a.assignee.kind === 'agent' && a.assignee.agent === agent)?.name || agent;
  const handed = assignee?.kind === 'agent' && assignee.agent === agent && !assignee.companion;
  const ready = d.statuses.find((s) => s.role === 'ready')?.id;
  const backlog = d.statuses.find((s) => s.role === 'backlog')?.id;
  const handTo = (on: boolean) => {
    setAssignee(on ? { kind: 'agent', agent } : null);
    if (on && ready && status === backlog) setStatus(ready);
    if (!on && backlog && status === ready) setStatus(backlog);
  };
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const editor = useRef<EditorHandle>(null);
  const typed = !!(title.trim() || body.trim());
  const close = async () => {
    if (typed && !(await confirm('Discard this issue? What you wrote is lost.', { action: 'Discard', danger: true }))) return;
    onClose();
  };
  const create = async () => {
    if (!title.trim() || busy || switching) return;
    setBusy(true);
    const reply = await act(
      'create-issue',
      {
        board: d.board.id,
        title: title.trim(),
        body,
        status,
        priority,
        labels,
        assignee,
        estimate,
        due,
        parent,
        project,
        linear: linearOn(d) && linear,
      },
      { quiet: true },
    );
    setBusy(false);
    if (!reply) return;
    if (reply.issue) onCreated?.(reply.issue, more);
    if (more) {
      setTitle('');
      setBody('');
      titleRef.current?.focus();
    } else onClose();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void create();
    }
  };
  return (
    <FullSheet
      open={open}
      onClose={close}
      label="New issue"
      initialFocus="textarea"
      center={
        <BoardPicker
          boards={all.boards}
          value={boardKey}
          onChange={setBoardKey}
          onNew={
            onNewBoard &&
            (() => {
              onNewBoard('team');
            })
          }
        />
      }
      action={
        <Button
          label="Create issue"
          icon="up"
          iconOnly
          variant="primary"
          busy={busy || switching}
          disabled={!title.trim()}
          onClick={create}
        />
      }
    >
      {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions */}
      <div {...stylex.props(styles.fields)} onKeyDown={onKeyDown}>
        <TextArea
          value={title}
          onChange={(v) => {
            setTitle(v.replace(/\n/g, ' '));
          }}
          label="Issue title"
          placeholder="Issue title"
          look={styles.title}
          spellCheck
          areaRef={titleRef}
          more={{ rows: 1 }}
          onKeyDown={(e) => {
            // Enter goes on to the description, as in Linear
            if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
              e.preventDefault();
              editor.current?.focus();
            }
          }}
        />
        <Editor
          d={d}
          value={body}
          onChange={setBody}
          label="Description"
          placeholder="Description…"
          size="sheet"
          bare
          plain
          handle={editor}
        />
      </div>
      <Dock label="Properties and formatting">
        {/* the title and description first: a property shows once it is set, the rest behind More */}
        <ChipRow label="Properties" wrap={wide}>
          {agent && (
            <ToggleChip on={handed} onToggle={handTo}>
              <Icon name="bot" size={14} />
              Hand to {agentName}
            </ToggleChip>
          )}
          {(every || status !== (preset.status ?? firstOpen(d))) && <StatusPicker d={d} value={status} onChange={setStatus} />}
          {(every || (assignee !== null && !handed)) && <AssigneePicker d={d} value={assignee} onChange={setAssignee} />}
          {(every || priority !== 0) && <PriorityPicker value={priority} onChange={setPriority} />}
          {(every || estimate !== null) && <EstimatePicker d={d} value={estimate} onChange={setEstimate} />}
          {(every || labels.length > 0) && <LabelPicker d={d} value={labels} onChange={setLabels} />}
          {((every && d.projects.length > 0) || !!project) && <ProjectPicker d={d} value={project} onChange={setProject} />}
          {(every || !!due) && <DuePicker value={due} onChange={setDue} />}
          {(every || !!parent) && <IssuePicker d={d} label="Parent issue" value={parent} onChange={setParent} none="No parent" />}
          {every && linearOn(d) && (
            <ToggleChip on={linear} onToggle={setLinear}>
              <Brand name="linear" />
              Also in Linear
            </ToggleChip>
          )}
          <ToggleChip on={every} onToggle={setEvery}>
            <Icon name="more" size={14} />
            More
          </ToggleChip>
        </ChipRow>
        <FormatBar
          keys={FORMAT_KEYS}
          onPress={(kind) => {
            editor.current?.format(kind);
          }}
        />
        {wide && (
          <div {...stylex.props(styles.foot)}>
            <span {...stylex.props(styles.option)}>
              <Switch
                on={more}
                label="Create more"
                onToggle={() => {
                  setMore((v) => !v);
                }}
              />
              Create more
            </span>
            <span {...stylex.props(styles.grow)} />
            <span {...stylex.props(styles.keys)} aria-hidden>
              <Kbd>⌘</Kbd>
              <Kbd>↵</Kbd> to create
            </span>
          </div>
        )}
      </Dock>
    </FullSheet>
  );
}
