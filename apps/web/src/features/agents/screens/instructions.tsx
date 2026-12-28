import { useState } from 'react';
import type { SharedInstructions } from '@agentlab/core/hub-parts';
import { INSTRUCTIONS_MAX, tidyInstructions } from '@agentlab/core/instructions-rules';
import { errorText } from '@agentlab/core/text-rules';
import {
  AreaField,
  FieldNote,
  FormSheet,
  GlyphTile,
  Group,
  PageSheet,
  press,
  Prose,
  Row,
  say,
  useAsk,
  Wraps,
} from '@agentlab/ui';
import { useSaveInstructions } from '@/shared/api/actions';
import { useInstructions } from '@/shared/api/queries';
import { thousands } from '@/shared/utils/format';

const TITLE = 'Instructions for everyone';

/** The admin's row: one text every agent gets in its instructions. */
export function InstructionsForEveryone({ disabled }: { disabled: boolean }) {
  const read = useInstructions();
  const [open, setOpen] = useState(false);
  const now = read.data;
  return (
    <>
      <Group header="Instructions" footer="One text every agent reads, on Claude and on Codex.">
        <Row
          icon={<GlyphTile icon="edit" />}
          title={<Wraps>{TITLE}</Wraps>}
          detail={read.isError ? 'Can’t read them' : now && (now.text ? 'Set' : 'Not set')}
          chevron
          disabled={disabled || !now}
          render={press(() => {
            void read.refetch();
            setOpen(true);
          })}
        />
      </Group>
      {open && now && (
        <EditSheet
          now={now}
          onClose={() => {
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

function EditSheet({ now, onClose }: { now: SharedInstructions; onClose: () => void }) {
  const save = useSaveInstructions();
  const ask = useAsk();
  const [base, setBase] = useState(now);
  const [text, setText] = useState(now.text);
  const [busy, setBusy] = useState(false);
  const [theirs, setTheirs] = useState(false); // someone else saved since this sheet read the text
  const next = tidyInstructions(text);
  const over = next.length > INSTRUCTIONS_MAX;

  const put = async (words: string) => {
    setBusy(true);
    try {
      const answer = await save(words, base.revision);
      if (answer.saved) {
        say(answer.text ? 'Saved. New chats get it within a minute.' : 'Removed for every agent.');
        onClose();
        return;
      }
      setBase(answer);
      setTheirs(true);
      say('Not saved: someone else changed it', { bad: true });
    } catch (error) {
      say(`Not saved: ${errorText(error)}`, { bad: true });
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    const typed = next !== base.text;
    if (!typed || (await ask({ title: 'Discard your changes?', confirm: 'Discard', danger: true }))) onClose();
  };

  const remove = async () => {
    const sure = await ask({
      title: 'Remove the instructions?',
      text: 'New chats of every agent stop getting them.',
      confirm: 'Remove',
      danger: true,
    });
    if (sure) await put('');
  };

  return (
    <FormSheet
      open
      roomy
      onOpenChange={(o) => {
        if (!o) void cancel();
      }}
      onCancel={() => void cancel()}
      title="Everyone" // a longer one pushes Save off a narrow phone
      submit="Save"
      busy={busy}
      canSubmit={!over && next !== base.text}
      onSubmit={() => void put(next)}
    >
      <Group footer="Every agent gets this in new chats. Chats already running keep the old text. Markdown works.">
        <AreaField
          tall
          aria-label={TITLE}
          aria-invalid={over}
          value={text}
          placeholder={'- Write commit messages in English.\n- Ask before installing anything.'}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
      </Group>
      <FieldNote bad={over}>
        {thousands(next.length)} of {thousands(INSTRUCTIONS_MAX)} characters
      </FieldNote>
      {theirs && (
        <>
          <FieldNote bad>
            Someone else saved this while you were writing. Save again to replace their text with yours.
          </FieldNote>
          <Prose>{base.text || 'They removed it.'}</Prose>
          <Group>
            <Row
              variant="action"
              title="Use their text"
              render={press(() => {
                setText(base.text);
                setTheirs(false);
              })}
            />
          </Group>
        </>
      )}
      {base.text && !theirs && (
        <Group>
          <Row variant="destructive" title="Remove for everyone…" render={press(() => void remove())} />
        </Group>
      )}
    </FormSheet>
  );
}

/** What a person's agent is told by the admins, to read; nothing while there is nothing. */
export function SharedInstructionsRow() {
  const { data } = useInstructions();
  const [open, setOpen] = useState(false);
  if (!data?.text) return null;
  return (
    <>
      <Row
        icon={<GlyphTile icon="edit" />}
        title={<Wraps>{TITLE}</Wraps>}
        detail="From your organization"
        chevron
        render={press(() => {
          setOpen(true);
        })}
      />
      <PageSheet open={open} onOpenChange={setOpen} title={TITLE}>
        <Group footer="Your admins set this, and only they can change it. Your agent gets it in new chats.">
          <Prose>{data.text}</Prose>
        </Group>
      </PageSheet>
    </>
  );
}
