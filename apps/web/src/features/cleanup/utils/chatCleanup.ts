import type { ChatCleanup, ChatRule, FilesRule } from '@agentlab/core/chat-cleanup';
import { CHAT_KINDS, type ChatAction, type ChatKind } from '@agentlab/core/cleanup-rules';

/** One save: the kinds, the copies or the files it changes. */
export interface CleanupChange {
  chats?: Partial<ChatCleanup['chats']>;
  copies?: boolean;
  files?: FilesRule;
}

export const applyChange = (c: ChatCleanup, change: CleanupChange): ChatCleanup => ({
  chats: { ...c.chats, ...change.chats },
  copies: change.copies ?? c.copies,
  files: change.files ?? c.files,
});

/** `shown` with only what `change` touched put back as `was` had it. */
export const undoChange = (shown: ChatCleanup, was: ChatCleanup, change: CleanupChange): ChatCleanup =>
  applyChange(shown, {
    chats: Object.fromEntries(Object.keys(change.chats ?? {}).map((kind) => [kind, was.chats[kind as ChatKind]])),
    ...(change.copies === undefined ? {} : { copies: was.copies }),
    ...(change.files === undefined ? {} : { files: was.files }),
  });

const days = (n: number): string => (n === 1 ? '1 day' : `${n} days`);

/** "Keep", "Archive, 30 days" or "Delete, 7 days". */
export function ruleValue(rule: ChatRule): string {
  if (rule.action === 'keep') return 'Keep';
  return `${rule.action === 'archive' ? 'Archive' : 'Delete'}, ${days(rule.days)}`;
}

export const filesValue = (files: FilesRule): string => (files.on ? 'On' : 'Off');

/** What saving an action will do, said before it is saved. */
export function outcome(action: ChatAction, quiet: number): string {
  if (action === 'keep') return 'Nothing happens to these chats.';
  const gone = `Chats quiet for more than ${days(quiet)} are ${action}d at the next cleanup.`;
  return action === 'archive' ? `${gone} Unarchive one in T3 to bring it back.` : `${gone} This can’t be undone.`;
}

export const filesOutcome = (files: FilesRule): string =>
  `At the next cleanup, files untouched for more than ${days(files.deletedDays)} go for deleted and helper chats, ` +
  `and for more than ${days(files.days)} for the rest. This can’t be undone, and those chats can’t go on.`;

/** "Off", or how many kinds of chat are cleaned. */
export function chatCleanupLine(c: ChatCleanup): string {
  const kinds = CHAT_KINDS.filter((kind) => c.chats[kind].action !== 'keep').length;
  if (kinds) return `${kinds} ${kinds === 1 ? 'kind' : 'kinds'} of chat`;
  return c.copies || c.files.on ? 'Files only' : 'Off';
}
