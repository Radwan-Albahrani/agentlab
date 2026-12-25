// The rules for Claude's and Codex's own files of each chat (sessions.service.ts removes them). T3 keeps every chat's
// text, so an old chat stays readable and searchable without them; they are what lets a chat go on. So a chat a person
// started keeps them as long as T3 has the chat. With the owner's files cleanup on, a helper's (a delegated task, a
// subagent) and a deleted chat's go after its days, and the rest (chats other programs started, sessions T3 never had)
// after theirs, both sooner while storage fills up.
import type { FilesRule } from '@agentlab/core/chat-cleanup';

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

// The days of each group of sessions, in an agent whose storage is filling up no longer than `fullDays`.
export interface SessionDays {
  helpers: number; // helpers' chats and deleted ones
  others: number;
}

export function sessionDays(rule: FilesRule, full: boolean): SessionDays {
  const shorter = (days: number): number => (full ? Math.min(days, rule.fullDays) : days);
  return { helpers: shorter(rule.deletedDays), others: shorter(rule.days) };
}

// How many days a session stays after it was last written to; undefined: always.
export function daysOf(session: string, chats: ChatSessions, days: SessionDays): number | undefined {
  if (chats.own.has(session)) return undefined;
  return chats.helpers.has(session) ? days.helpers : days.others;
}
