// The rules for Claude's and Codex's own files of each chat (sessions.service.ts removes them). T3 keeps every chat's
// text, so an old chat stays readable and searchable without them; they are what lets a chat go on. So a chat a person
// started keeps them as long as T3 has the chat, a helper's (a delegated task, a subagent) and a deleted chat's (a review
// after its week) go after a week, and the rest (chats other programs started, sessions T3 never had) after a month, sooner while storage fills up.
export const TRANSCRIPT_DAYS = 30;
export const TRANSCRIPT_FULL_DAYS = 14; // the same while storage fills
export const HELPER_DAYS = 7;
export const STATE_DAYS = 30; // what Claude Code writes beside its sessions

export const CLAUDE_PROJECTS = 'home/.claude/projects'; // under the agent's folder: <project>/<session>.jsonl, <session>/
export const CODEX_SESSIONS = 'home/.codex/sessions'; // <year>/<month>/<day>/rollout-<time>-<session>.jsonl
export const CLAUDE_STATE = 'home/.claude';
// Claude Code would clear these by the age it keeps chats for, which agentlab raises (platform/files/claude.ts).
export const STATE_FOLDERS = [
  'child-logs',
  'debug',
  'file-history',
  'image-cache',
  'paste-cache',
  'plans',
  'session-env',
  'shell-snapshots',
  'tasks',
  'todos',
  'uploads',
  'usage-data',
];

const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const CLAUDE_NAME = new RegExp(`^(${ID})(?:\\.|$)`);
const CODEX_NAME = new RegExp(`(${ID})\\.jsonl`);

// Whose chats use which sessions, by the agent's T3.
export interface ChatSessions {
  own: ReadonlySet<string>; // chats a person started, still in T3
  helpers: ReadonlySet<string>; // used by helpers' or deleted chats alone
}

// The session a name in a Claude project folder belongs to; undefined for what is no session's (Claude's memory notes).
export function claudeSession(name: string, dir: boolean): string | undefined {
  const id = CLAUDE_NAME.exec(name)?.[1];
  if (id) return id;
  return (dir ? name === 'connector-downloads' : name.endsWith('.jsonl')) ? name : undefined;
}

export const codexSession = (name: string): string => CODEX_NAME.exec(name)?.[1] ?? name;

// How many days a session stays after it was last written to; undefined: always.
export function daysOf(session: string, chats: ChatSessions, days: number): number | undefined {
  if (chats.own.has(session)) return undefined;
  return chats.helpers.has(session) ? Math.min(HELPER_DAYS, days) : days;
}
