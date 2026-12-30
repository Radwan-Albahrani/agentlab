import { useState } from 'react';
import { useParams } from 'react-router';
import { useNav } from '@/shared/api/queries';
import { agentName } from '@/shared/utils/hostAgent';
import type { ChatKind } from '@agentlab/core/cleanup-rules';
import {
  EmptyState,
  EndLines,
  GlyphTile,
  Group,
  Icon,
  press,
  Row,
  Screen,
  SkeletonRows,
  SwitchRow,
  useNarrow,
  Wraps,
} from '@agentlab/ui';
import { useChatCleanup, useSaveChatCleanup } from '@/features/cleanup/api/chatCleanup';
import { FilesSheet, RuleSheet } from '@/features/cleanup/components/CleanupSheets';
import { filesValue, ruleValue } from '@/features/cleanup/utils/chatCleanup';

const KINDS: readonly { kind: ChatKind; icon: string; title: string; detail: string }[] = [
  { kind: 'helpers', icon: 'branch', title: 'Helpers', detail: 'Subagents and tasks.' },
  { kind: 'reviews', icon: 'eye', title: 'Reviews', detail: 'Pull request reviews.' },
  { kind: 'watches', icon: 'bell', title: 'PR watches', detail: 'Their setup and checks.' },
  { kind: 'tasks', icon: 'chat', title: 'Companion tasks', detail: 'Work for your companions.' },
  { kind: 'runs', icon: 'checklist', title: 'Board runs', detail: 'Docket runs and mentions.' },
  { kind: 'other', icon: 'sparkle', title: 'Other', detail: 'QA kits and the like.' },
  { kind: 'own', icon: 'person', title: 'Your own', detail: 'Also any of unknown origin.' },
];

/** What the automatic cleanup does with one agent's old chats: nothing until its owner says. */
export default function ChatCleanupScreen() {
  const { name = '' } = useParams();
  const read = useChatCleanup(name);
  const save = useSaveChatCleanup(name);
  const host = !!useNav().data?.agents.find((a) => a.name === name)?.host;
  const [editing, setEditing] = useState<ChatKind | 'files' | null>(null);
  const d = read.data;
  // on the narrowest phones a value takes two lines ("Delete" over "10 days"), leaving the description its room
  const narrow = useNarrow();
  const edited = KINDS.find((k) => k.kind === editing);
  const close = () => {
    setEditing(null);
  };
  return (
    <Screen title="Chat cleanup" back={{ label: agentName({ name, host }), to: `/agents/${name}` }} width="readable">
      {read.isError && !d ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t reach this agent">
          {read.error.message}
        </EmptyState>
      ) : !d ? (
        <SkeletonRows count={6} />
      ) : (
        <>
          <Group
            header="Chats"
            footer="Pinned chats and unfinished work are always kept. A chat isn’t deleted while a chat it started stays."
          >
            {KINDS.map((k) => (
              <Row
                key={k.kind}
                icon={<GlyphTile icon={k.icon} />}
                title={k.title}
                detail={<Wraps>{k.detail}</Wraps>}
                wrap
                // not `value`, which a phone cuts short: what happens to the chats is read whole
                trailing={
                  narrow ? (
                    <EndLines>{ruleValue(d.chats[k.kind]).replace(', ', '\n')}</EndLines>
                  ) : (
                    ruleValue(d.chats[k.kind])
                  )
                }
                chevron
                render={press(() => {
                  setEditing(k.kind);
                })}
              />
            ))}
          </Group>
          <Group header="Leftover files">
            <SwitchRow
              icon={<GlyphTile icon="list" />}
              title="Compaction copies"
              detail={<Wraps>Spare copies T3 leaves behind when it compacts a chat.</Wraps>}
              wrap
              checked={d.copies}
              onCheckedChange={(copies) => {
                save({ copies });
              }}
            />
            <Row
              icon={<GlyphTile icon="folder" />}
              title="Session files"
              detail={<Wraps>Claude’s and Codex’s.</Wraps>}
              wrap
              trailing={filesValue(d.files)}
              chevron
              render={press(() => {
                setEditing('files');
              })}
            />
          </Group>
          {edited && (
            <RuleSheet
              key={edited.kind}
              title={edited.title}
              own={edited.kind === 'own'}
              rule={d.chats[edited.kind]}
              onSave={(rule) => {
                save({ chats: { [edited.kind]: rule } });
              }}
              onClose={close}
            />
          )}
          {editing === 'files' && (
            <FilesSheet
              files={d.files}
              host={host}
              onSave={(files) => {
                save({ files });
              }}
              onClose={close}
            />
          )}
        </>
      )}
    </Screen>
  );
}
