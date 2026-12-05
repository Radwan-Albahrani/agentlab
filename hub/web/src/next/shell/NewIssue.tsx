import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useDocketBoard, useDocketBoards } from '../../api/docket';
import { useCreateIssue } from '../../api/next';
import type { DocketActor, DocketBoard, DocketPriority } from '../../api/types';
import { PRIORITY_LABEL, PRIORITIES } from '../../lib/docket';
import {
  BodyField,
  ChipMenu,
  ConfirmDialog,
  FormSheet,
  Inline,
  KeyboardToolbar,
  say,
  sayError,
  TitleField,
  ToggleChip,
} from '../ds';

const firstOpen = (d: DocketBoard) =>
  (d.statuses.find((s) => s.type === 'backlog') ?? d.statuses.find((s) => s.type === 'unstarted') ?? d.statuses[0])?.id ?? '';

/** The new-issue sheet: a title, a description, and the issue's properties as chips that ride above the keyboard. */
export function NewIssue({
  open,
  title: preset,
  onOpenChange,
}: {
  open: boolean;
  title: string;
  onOpenChange: (open: boolean) => void;
}) {
  const boards = useDocketBoards().data?.boards ?? [];
  const [boardKey, setBoardKey] = useState('');
  const key = boardKey || boards.find((b) => b.role !== 'viewer')?.key || '';
  const board = useDocketBoard(open ? key : '').data;
  const create = useCreateIssue();
  const navigate = useNavigate();
  const [title, setTitle] = useState(preset);
  const [body, setBody] = useState('');
  const [status, setStatus] = useState('');
  const [priority, setPriority] = useState<DocketPriority>(0);
  const [assignee, setAssignee] = useState<DocketActor | null>(null);
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState(false);

  // opened again (from the palette with what was typed): its title starts there
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open && preset) setTitle(preset);
  }
  // another board has its own statuses and people: what was picked on the last one goes
  const [shown, setShown] = useState('');
  if (board && board.board.id !== shown) {
    setShown(board.board.id);
    setStatus(firstOpen(board));
    setAssignee(null);
  }

  const agent = board?.me.agents[0] ?? '';
  const handed = assignee?.kind === 'agent' && assignee.agent === agent;
  const ready = board?.statuses.find((s) => s.role === 'ready')?.id;
  const typed = !!(title.trim() || body.trim());
  const reset = () => {
    setTitle('');
    setBody('');
    setPriority(0);
    setAssignee(null);
  };
  const close = () => {
    if (typed) setDiscard(true);
    else onOpenChange(false);
  };
  const submit = async () => {
    if (!board) return;
    setBusy(true);
    try {
      const reply = await create({ board: board.board.id, title: title.trim(), body, status, priority, assignee, labels: [] });
      const made = reply.issue;
      onOpenChange(false);
      reset();
      say(made ? `${made.identifier} created` : 'Issue created', {
        action: made ? { label: 'Open', run: () => navigate(`/next/docket/${made.identifier}`) } : undefined,
      });
    } catch (e) {
      sayError(e);
    } finally {
      setBusy(false);
    }
  };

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
        canSubmit={!!title.trim() && !!board}
        busy={busy}
        onSubmit={() => void submit()}
        onCancel={close}
      >
        <TitleField
          aria-label="Title"
          placeholder="Issue title"
          enterKeyHint="next"
          value={title}
          onChange={(e) => {
            setTitle(e.target.value.replace(/\n/g, ' '));
          }}
        />
        <BodyField
          aria-label="Description"
          placeholder="Add a description…"
          value={body}
          onChange={(e) => {
            setBody(e.target.value);
          }}
        />
        <KeyboardToolbar aria-label="Properties" always>
          <Inline gap="sm">
            {boards.length > 1 && (
              <ChipMenu
                label="Board"
                icon="board"
                value={key}
                options={boards.filter((b) => b.role !== 'viewer').map((b) => ({ value: b.key, label: b.name }))}
                onChange={setBoardKey}
              />
            )}
            {board && (
              <ChipMenu
                label="Status"
                value={status}
                options={board.statuses.map((s) => ({ value: s.id, label: s.name }))}
                onChange={setStatus}
              />
            )}
            <ChipMenu
              label="Priority"
              value={String(priority)}
              options={PRIORITIES.map((p) => ({ value: String(p), label: PRIORITY_LABEL[p] }))}
              onChange={(v) => {
                setPriority(Number(v) as DocketPriority);
              }}
            />
            {agent && (
              <ToggleChip
                icon="bot"
                on={handed}
                onChange={(on) => {
                  setAssignee(on ? { kind: 'agent', agent } : null);
                  if (on && ready) setStatus(ready);
                }}
              >
                {`Hand to ${agent}`}
              </ToggleChip>
            )}
          </Inline>
        </KeyboardToolbar>
      </FormSheet>
      <ConfirmDialog
        open={discard}
        title="Discard this issue?"
        text="What you wrote is lost."
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        destructive
        onAnswer={(yes) => {
          setDiscard(false);
          if (yes) {
            reset();
            onOpenChange(false);
          }
        }}
      />
    </>
  );
}
