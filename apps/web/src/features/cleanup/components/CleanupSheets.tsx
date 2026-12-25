import { useState } from 'react';
import type { ChatRule, FilesRule } from '@agentlab/core/chat-cleanup';
import { CHAT_ACTIONS, isCleanupDays, MAX_CLEANUP_DAYS, type ChatAction } from '@agentlab/core/cleanup-rules';
import {
  FieldNote,
  FormSheet,
  Group,
  Row,
  SegmentedControl,
  SegmentedControlItem,
  SwitchRow,
  TextField,
} from '@agentlab/ui';
import { filesOutcome, outcome } from '@/features/cleanup/utils/chatCleanup';

const QUICK = [7, 14, 30, 90];
const ACTION_WORDS: Record<ChatAction, string> = { keep: 'Keep', archive: 'Archive', delete: 'Delete' };
const RANGE = `A whole number of days from 1 to ${MAX_CLEANUP_DAYS}.`;
const CHOICE = '[role="radio"][aria-checked="true"], [role="switch"]';

const dayCount = (text: string): number | null => (isCleanupDays(Number(text)) ? Number(text) : null);

function DaysRow({ title, value, onChange }: { title: string; value: string; onChange: (text: string) => void }) {
  return (
    <Row
      title={title}
      wrap
      trailing={
        <TextField
          well
          aria-label={`${title}, days`}
          aria-invalid={dayCount(value) === null}
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_CLEANUP_DAYS}
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
          }}
          style={{ width: 88, minWidth: 0 }}
        />
      }
    />
  );
}

/** What happens to one kind of chat, and after how many quiet days. */
export function RuleSheet({
  title,
  own,
  rule,
  onSave,
  onClose,
}: {
  title: string;
  own: boolean;
  rule: ChatRule;
  onSave: (rule: ChatRule) => void;
  onClose: () => void;
}) {
  const [action, setAction] = useState<ChatAction>(rule.action);
  const [text, setText] = useState(String(rule.days));
  const typed = dayCount(text);
  const keeps = action === 'keep';
  const days = typed ?? rule.days;
  const changed = action !== rule.action || (!keeps && days !== rule.days);
  return (
    <FormSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={title}
      submit="Save"
      danger={action === 'delete'}
      initialFocus={CHOICE}
      canSubmit={changed && (keeps || typed !== null)}
      onSubmit={() => {
        onSave({ action, days });
        onClose();
      }}
    >
      <SegmentedControl
        aria-label="What happens"
        stretch
        value={action}
        onValueChange={(v) => {
          setAction(v as ChatAction);
        }}
      >
        {CHAT_ACTIONS.map((a) => (
          <SegmentedControlItem key={a} value={a}>
            {ACTION_WORDS[a]}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
      {!keeps && (
        <>
          <SegmentedControl
            aria-label="Quiet for, days"
            stretch
            value={text}
            onValueChange={(v) => {
              if (v) setText(v);
            }}
          >
            {QUICK.map((n) => (
              <SegmentedControlItem key={n} value={String(n)}>
                {n}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
          <Group>
            <DaysRow title="Quiet days" value={text} onChange={setText} />
          </Group>
        </>
      )}
      {!keeps && typed === null ? <FieldNote bad>{RANGE}</FieldNote> : <FieldNote>{outcome(action, days)}</FieldNote>}
      {own && action === 'delete' && (
        <FieldNote bad>These are your own chats. Once deleted, they can’t be brought back.</FieldNote>
      )}
    </FormSheet>
  );
}

/** Claude's and Codex's own session files: whether they go, and after how long. */
export function FilesSheet({
  files,
  host,
  onSave,
  onClose,
}: {
  files: FilesRule;
  host: boolean; // the host agent's storage is this machine's: it has no shorter time
  onSave: (files: FilesRule) => void;
  onClose: () => void;
}) {
  const [on, setOn] = useState(files.on);
  const [deleted, setDeleted] = useState(String(files.deletedDays));
  const [rest, setRest] = useState(String(files.days));
  const [full, setFull] = useState(String(files.fullDays));
  const next: FilesRule = {
    on,
    deletedDays: dayCount(deleted) ?? files.deletedDays,
    days: dayCount(rest) ?? files.days,
    fullDays: dayCount(full) ?? files.fullDays,
  };
  const valid = !on || [deleted, rest, full].every((text) => dayCount(text) !== null);
  const changed = (Object.keys(next) as (keyof FilesRule)[]).some((k) => next[k] !== files[k]);
  return (
    <FormSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Session files"
      submit="Save"
      danger={on}
      initialFocus={CHOICE}
      canSubmit={changed && valid}
      onSubmit={() => {
        onSave(next);
        onClose();
      }}
    >
      <Group footer="Claude’s and Codex’s own files of a chat, which let it go on. T3 keeps the text. Your own chats keep theirs.">
        <SwitchRow title="Remove old files" checked={on} onCheckedChange={setOn} />
      </Group>
      {on && (
        <Group
          header="Days untouched"
          footer={host ? undefined : 'The last applies while storage is over 70\u00a0% full.'}
        >
          <DaysRow title="Deleted and helper chats" value={deleted} onChange={setDeleted} />
          <DaysRow title="Other chats" value={rest} onChange={setRest} />
          {!host && <DaysRow title="When storage fills" value={full} onChange={setFull} />}
        </Group>
      )}
      {!valid ? <FieldNote bad>{RANGE}</FieldNote> : on && <FieldNote>{filesOutcome(next)}</FieldNote>}
    </FormSheet>
  );
}
