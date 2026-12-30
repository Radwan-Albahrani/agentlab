// The rules for T3's copies of Claude chats (copies.service.ts removes them). To compact a chat that still waits on
// background work, T3 forks its session, runs `/compact` in the fork and moves the chat over once it is quiet. A fork T3
// never moves to stays behind, as big as the chat. Every message of a fork names the one it was copied from
// (`forkedFrom`), so a copy goes only when its original holds each of them unchanged and it has nothing said since.
// When T3 does move the chat over, the session it left stays behind instead: it goes once the chat's session, itself such
// a fork, holds everything said in it. Ids don't help there (a later fork gives new ones), so what was said is compared.
export const COPY_TITLE = 'T3 Code (background compaction)'; // what T3 names such a fork
export const COPY_HOURS = 1; // a copy written to more recently stays
export const PROJECTS = 'home/.claude/projects'; // under the agent's folder: <project>/<session>.jsonl, <session>/
export const TAIL_BYTES = 262_144; // the end of a session file that names it a copy
export const LINE_MAX = 67_108_864; // a longer line makes a session file unreadable to the cleanup
export const SESSION_FILE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/;

const NOTE = 'This conversation is a copy. This background work belongs to the original conversation';
const COMPACT_ROWS =
  /^(?:<local-command-(?:caveat|stdout|stderr)>|<command-name>\/compact<\/command-name>|<task-notification>)/;

type Row = Record<string, unknown>;

const at = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Row)[key] : undefined;

export function rowOf(line: string): Row | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return typeof row === 'object' && row !== null ? (row as Row) : undefined;
  } catch {
    return undefined;
  }
}

// A message's text when text is all it holds.
function textOf(row: Row): string | undefined {
  const content = at(at(row, 'message'), 'content');
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || !content.every((part) => at(part, 'type') === 'text')) return undefined;
  return content.map((part) => String(at(part, 'text'))).join('');
}

// What a message or a prompt sent meanwhile says, whatever its id; undefined for a row that says nothing (a
// compaction's own or bookkeeping).
export function saidOf(row: Row): number | bigint | undefined {
  const type = row['type'];
  if ((type !== 'user' && type !== 'assistant' && type !== 'attachment') || byCompaction(row)) return undefined;
  return Bun.hash(`${type}${JSON.stringify(at(row['message'], 'content') ?? row['attachment'])}`);
}

// How many prompts wait to be read after this row, of the `waiting` before it: one that was read is a message too.
export function waitingAfter(row: Row, waiting: number): number {
  if (row['type'] !== 'queue-operation') return waiting;
  if (row['operation'] === 'enqueue') return waiting + 1;
  return row['operation'] === 'popAll' ? 0 : Math.max(0, waiting - 1);
}

// A row by its id and, for a message, what it says: the same for a copy's row and the one it was copied from.
export function markOf(uuid: string, row: Row): number | bigint {
  return Bun.hash(`${uuid}${String(row['type'])}${JSON.stringify(at(at(row, 'message'), 'content'))}`);
}

// A row the compaction itself wrote into the copy: its command, its summary, Claude Code's note about the background
// work and its bookkeeping. Anything else (a prompt, an answer) was said in the copy alone.
function byCompaction(row: Row): boolean {
  const type = row['type'];
  if (type === 'queue-operation' && row['operation'] === 'enqueue') {
    const content = String(row['content']);
    return content === '/compact' || content.includes(NOTE);
  }
  if (type === 'attachment') return at(row['attachment'], 'type') !== 'queued_command';
  if (type === 'user') {
    if (row['isCompactSummary'] === true) return true;
    const text = textOf(row) ?? '';
    return COMPACT_ROWS.test(text) && (!text.startsWith('<task-notification>') || text.includes(NOTE));
  }
  if (type === 'assistant') return textOf(row) === 'No response requested.';
  return row['message'] === undefined;
}

// A copy being read: the session it was made from and the mark of each row copied from there.
export interface Copy {
  source: string;
  title: string;
  marks: Set<number | bigint>;
}

export const noCopy = (): Copy => ({ source: '', title: '', marks: new Set() });

// One more row of the copy; false once it can't go: something was said in it, or it was made from two sessions.
export function addRow(copy: Copy, row: Row): boolean {
  if (row['type'] === 'custom-title') copy.title = String(row['customTitle']);
  const from = row['forkedFrom'];
  if (from === undefined || from === null) return byCompaction(row);
  const [session, uuid] = [at(from, 'sessionId'), at(from, 'messageUuid')];
  if (typeof session !== 'string' || typeof uuid !== 'string') return false;
  if (copy.source && copy.source !== session) return false;
  copy.source = session;
  copy.marks.add(markOf(uuid, row));
  return true;
}

// The end of `session`'s file has the row that names it a copy.
export function titledCopy(tail: string, session: string): boolean {
  return tail
    .split('\n')
    .some((line) => line.includes(COPY_TITLE) && line.includes(session) && rowOf(line)?.['customTitle'] === COPY_TITLE);
}
