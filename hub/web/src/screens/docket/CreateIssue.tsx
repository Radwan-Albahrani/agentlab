import * as stylex from '@stylexjs/stylex';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { DocketAct } from '../../api/docket';
import type { Docket, DocketCard, DocketPriority } from '../../api/types';
import { isClosedType } from '../../lib/docket';
import { useFeedback } from '../../lib/feedback';
import { useWide } from '../../lib/useMedia';
import { colors, font, media, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Switch } from '../../ui/controls';
import { Dialog, Sheet } from '../../ui/Dialog';
import { TextArea } from '../../ui/inputs';
import { Kbd } from '../../ui/text';
import { Editor } from './Editor';
import {
  AssigneePicker,
  DuePicker,
  EstimatePicker,
  IssuePicker,
  LabelPicker,
  PriorityPicker,
  StatusPicker,
  type Assignment,
} from './pickers';

const styles = stylex.create({
  form: { display: 'grid', gap: space.md, minWidth: 0 },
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
  chips: { display: 'flex', flexWrap: 'wrap', gap: space.xs, minWidth: 0 },
  foot: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.lg,
    paddingBlockStart: space.md,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    fontSize: text.sm,
    color: colors.muted,
  },
  option: { display: 'inline-flex', alignItems: 'center', gap: space.xs },
  grow: { flexGrow: 1 },
  // a touch screen has no keyboard to press them on
  keys: {
    display: { default: 'inline-flex', [media.coarse]: 'none' },
    alignItems: 'center',
    gap: space.xxs,
    color: colors.faint,
    fontSize: text.xs,
  },
});

/** What a new issue starts with: the column's status, the issue it goes under, a title already typed. */
export interface IssuePreset {
  status?: string;
  parent?: string;
  title?: string;
  priority?: DocketPriority;
  labels?: string[];
}

/** A new issue, Linear's way: a large title, a description with @mentions, and a row of its properties. Cmd+Enter
 * creates it; "Create more" keeps the dialog for the next; Escape asks before it drops what was typed. A sheet on a
 * phone. Open it with a `preset` (the column's +, a sub-issue, the C key). */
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
  onCreated?: (card: DocketCard) => void;
}) {
  const wide = useWide();
  const { confirm } = useFeedback();
  const [typed, setTyped] = useState(false);
  // a new form each time it opens, from its preset
  const [round, setRound] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setRound((n) => n + 1);
      setTyped(false);
    }
  }
  const close = async () => {
    if (typed && !(await confirm('Discard this issue? What you wrote is lost.', { action: 'Discard', danger: true }))) return;
    onClose();
  };
  const form = <Form key={round} d={d} preset={preset} act={act} onTyped={setTyped} onDone={onClose} onCreated={onCreated} />;
  return wide ? (
    <Dialog open={open} onClose={() => void close()} title="New issue" wide="form">
      {form}
    </Dialog>
  ) : (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) void close();
      }}
      label="New issue"
    >
      {form}
    </Sheet>
  );
}

function Form({
  d,
  preset,
  act,
  onTyped,
  onDone,
  onCreated,
}: {
  d: Docket;
  preset: IssuePreset;
  act: DocketAct;
  onTyped: (typed: boolean) => void;
  onDone: () => void;
  onCreated?: (card: DocketCard) => void;
}) {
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
  const [busy, setBusy] = useState(false);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  // the dialog opens to write its title
  useEffect(() => {
    titleRef.current?.focus();
  }, []);
  const typing = (t: string, b: string) => {
    onTyped(!!(t.trim() || b.trim()));
  };
  const create = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const reply = await act({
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
    });
    setBusy(false);
    if (!reply) return;
    if (reply.card) onCreated?.(reply.card);
    if (more) {
      setTitle('');
      setBody('');
      typing('', '');
      titleRef.current?.focus();
    } else {
      onTyped(false);
      onDone();
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void create();
    }
  };
  // a form: the keys are the fields' own, Cmd+Enter is caught as they bubble
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions
    <div {...stylex.props(styles.form)} onKeyDown={onKeyDown}>
      <TextArea
        value={title}
        onChange={(v) => {
          setTitle(v.replace(/\n/g, ' '));
          typing(v, body);
        }}
        label="Issue title"
        placeholder="Issue title"
        look={styles.title}
        spellCheck
        areaRef={titleRef}
        more={{ rows: 1 }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) e.preventDefault();
        }}
      />
      <Editor
        d={d}
        value={body}
        onChange={(v) => {
          setBody(v);
          typing(title, v);
        }}
        label="Description"
        placeholder="Add a description…"
        hint="@ to mention a person or a companion"
        size="doc"
        bare
      />
      <div {...stylex.props(styles.chips)}>
        <StatusPicker d={d} value={status} onChange={setStatus} />
        <PriorityPicker value={priority} onChange={setPriority} />
        <AssigneePicker
          d={d}
          value={who}
          onChange={(pick) => {
            setWho((w) =>
              pick.kind === 'person' ? { ...w, assignee: pick.person } : { ...w, agent: pick.on, persona: pick.persona },
            );
          }}
        />
        <LabelPicker d={d} value={labels} onChange={setLabels} />
        <EstimatePicker d={d} value={estimate} onChange={setEstimate} />
        <DuePicker value={due} onChange={setDue} />
        <IssuePicker d={d} label="Parent issue" value={parent} onChange={setParent} none="No parent" />
      </div>
      <div {...stylex.props(styles.foot)}>
        {d.settings.linear_team && (
          <span {...stylex.props(styles.option)}>
            <Switch
              on={linear}
              label="Also in Linear"
              onToggle={() => {
                setLinear((v) => !v);
              }}
            />
            Also in Linear
          </span>
        )}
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
          <Kbd>↵</Kbd>
        </span>
        <Button label="Create issue" variant="primary" busy={busy} disabled={!title.trim()} onClick={create} />
      </div>
    </div>
  );
}
