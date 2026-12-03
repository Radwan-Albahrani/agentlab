import * as stylex from '@stylexjs/stylex';
import { useRef, useState, type KeyboardEvent } from 'react';
import type { DocketAct } from '../../api/docket';
import type { Docket, DocketCard, DocketPriority } from '../../api/types';
import { isClosedType } from '../../lib/docket';
import { useFeedback } from '../../lib/feedback';
import { useWide } from '../../lib/useMedia';
import { colors, font, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { ChipRow, Dock, FormatBar, FullSheet } from '../../ui/Composer';
import { Switch } from '../../ui/controls';
import { Brand } from '../../ui/Icon';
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
  StatusPicker,
  type Assignment,
} from './pickers';

const styles = stylex.create({
  // the title and description are the page; Cmd+Enter is heard as their keys bubble
  fields: { display: 'contents' },
  title: {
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
}

/** A new issue as Linear's app writes one: the whole screen on a phone, a dialog on a desktop (`FullSheet`). */
export function CreateIssue({
  d,
  open,
  preset,
  act,
  onClose,
  onCreated,
}: {
  d: Docket;
  open: boolean;
  preset: IssuePreset;
  act: DocketAct;
  onClose: () => void;
  onCreated?: (card: DocketCard, message: string, more: boolean) => void;
}) {
  // a new form each time it opens, from its preset
  const [round, setRound] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setRound((n) => n + 1);
  }
  return <Form key={round} d={d} open={open} preset={preset} act={act} onClose={onClose} onCreated={onCreated} />;
}

function Form({
  d,
  open,
  preset,
  act,
  onClose,
  onCreated,
}: {
  d: Docket;
  open: boolean;
  preset: IssuePreset;
  act: DocketAct;
  onClose: () => void;
  onCreated?: (card: DocketCard, message: string, more: boolean) => void;
}) {
  const wide = useWide();
  const { confirm } = useFeedback();
  const firstOpen = d.statuses.find((s) => s.role === 'backlog') ?? d.statuses.find((s) => !isClosedType(s.type));
  const [title, setTitle] = useState(preset.title ?? '');
  const [body, setBody] = useState('');
  const [status, setStatus] = useState(preset.status ?? firstOpen?.id ?? '');
  const [priority, setPriority] = useState<DocketPriority>(preset.priority ?? 0);
  const [who, setWho] = useState<Assignment>({ assignee: null, agent: false, persona: '' });
  const [labels, setLabels] = useState<string[]>(preset.labels ?? []);
  const [estimate, setEstimate] = useState<number | null>(null);
  const [due, setDue] = useState('');
  const [parent, setParent] = useState(preset.parent ?? '');
  const [linear, setLinear] = useState(!!d.settings.linear_team);
  const [more, setMore] = useState(false);
  // one board today (the agent's); the pill is its picker, for team and private boards to come
  const [board, setBoard] = useState(d.agent);
  const [busy, setBusy] = useState(false);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const editor = useRef<EditorHandle>(null);
  const typed = !!(title.trim() || body.trim());
  const close = async () => {
    if (typed && !(await confirm('Discard this issue? What you wrote is lost.', { action: 'Discard', danger: true }))) return;
    onClose();
  };
  const create = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const reply = await act(
      {
        op: 'create',
        title: title.trim(),
        body,
        status,
        priority,
        labels,
        ...(who.assignee ? { assignee: who.assignee } : {}),
        agent: who.agent,
        persona: who.persona,
        estimate,
        due,
        parent,
        linear: !!d.settings.linear_team && linear,
      },
      { quiet: true },
    );
    setBusy(false);
    if (!reply) return;
    if (reply.card) onCreated?.(reply.card, reply.message, more);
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
      center={<BoardPicker boards={[{ id: d.agent, name: d.agent }]} value={board} onChange={setBoard} />}
      action={
        <Button label="Create issue" icon="up" iconOnly variant="primary" busy={busy} disabled={!title.trim()} onClick={create} />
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
        <ChipRow label="Properties" wrap={wide}>
          <StatusPicker d={d} value={status} onChange={setStatus} />
          <AssigneePicker
            d={d}
            value={who}
            onChange={(pick) => {
              setWho((w) =>
                pick.kind === 'person' ? { ...w, assignee: pick.person } : { ...w, agent: pick.on, persona: pick.persona },
              );
            }}
          />
          <PriorityPicker value={priority} onChange={setPriority} />
          <EstimatePicker d={d} value={estimate} onChange={setEstimate} />
          <LabelPicker d={d} value={labels} onChange={setLabels} />
          <DuePicker value={due} onChange={setDue} />
          <IssuePicker d={d} label="Parent issue" value={parent} onChange={setParent} none="No parent" />
          {d.settings.linear_team && (
            <ToggleChip on={linear} onToggle={setLinear}>
              <Brand name="linear" />
              Also in Linear
            </ToggleChip>
          )}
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
