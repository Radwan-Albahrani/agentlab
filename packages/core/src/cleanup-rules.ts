// The kinds of chat the cleanup tells apart, what it can do with one, and the days it takes: shared with the web app.

// helpers: delegated tasks and subagents; reviews; watches: PR watches, their setup and check chats; tasks: companions'
// tasks; runs: Docket board runs and mentions; other: anything else agentlab started; own: the person's own, and any of
// unknown origin
export const CHAT_KINDS = ['helpers', 'reviews', 'watches', 'tasks', 'runs', 'other', 'own'] as const;
export type ChatKind = (typeof CHAT_KINDS)[number];

export const CHAT_ACTIONS = ['keep', 'archive', 'delete'] as const;
export type ChatAction = (typeof CHAT_ACTIONS)[number];

export const MAX_CLEANUP_DAYS = 365;

export const isCleanupDays = (days: number): boolean => Number.isInteger(days) && days >= 1 && days <= MAX_CLEANUP_DAYS;
