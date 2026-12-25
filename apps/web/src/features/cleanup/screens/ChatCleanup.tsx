import { useParams } from 'react-router';
import { useNav } from '@/shared/api/queries';
import { agentName } from '@/shared/utils/hostAgent';
import type { ChatCleanup } from '@agentlab/core/chat-cleanup';
import { EmptyState, GlyphTile, Group, Icon, Screen, SkeletonRows, SwitchRow, Wraps } from '@agentlab/ui';
import { useChatCleanup, useSaveChatCleanup } from '@/features/cleanup/api/chatCleanup';

interface Choice {
  key: keyof ChatCleanup;
  icon: string;
  title: string;
  detail: string;
}

const CHATS: readonly Choice[] = [
  { key: 'helpers', icon: 'branch', title: 'Helper chats', detail: 'Deleted after 7 quiet days.' },
  { key: 'reviews', icon: 'eye', title: 'Review chats', detail: 'Deleted after 7 quiet days.' },
  {
    key: 'started',
    icon: 'sparkle',
    title: 'Other agentlab chats',
    detail: 'Watches, companion tasks, board runs. Deleted after 30 quiet days.',
  },
  {
    key: 'own',
    icon: 'archive',
    title: 'Your own chats',
    detail: 'Archived after 30 quiet days, never deleted. Unarchive one in T3 to bring it back.',
  },
];

const FILES: readonly Choice[] = [
  {
    key: 'copies',
    icon: 'list',
    title: 'Compaction copies',
    detail: 'Spare copies T3 made to compact a chat. Deleted once the chat has it all.',
  },
  {
    key: 'files',
    icon: 'folder',
    title: 'Old session files',
    detail: 'Claude’s and Codex’s files of old and deleted chats. Deleted after 7 to 30 days. Your chats keep theirs.',
  },
];

/** The automatic chat cleanups of one agent, each off until its owner turns it on. */
export default function ChatCleanupScreen() {
  const { name = '' } = useParams();
  const read = useChatCleanup(name);
  const save = useSaveChatCleanup(name);
  const host = useNav().data?.agents.find((a) => a.name === name)?.host;
  const d = read.data;
  const rows = (choices: readonly Choice[], on: ChatCleanup) =>
    choices.map((c) => (
      <SwitchRow
        key={c.key}
        icon={<GlyphTile icon={c.icon} />}
        title={c.title}
        detail={<Wraps>{c.detail}</Wraps>}
        wrap
        checked={on[c.key]}
        onCheckedChange={(checked) => {
          save(c.key, checked);
        }}
      />
    ));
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
          <Group header="Chats" footer="Pinned chats and unfinished work are always kept.">
            {rows(CHATS, d)}
          </Group>
          <Group header="Leftover files" footer="Everything on this page is off until you turn it on.">
            {rows(FILES, d)}
          </Group>
        </>
      )}
    </Screen>
  );
}
