// Shared builds: the choices and limits the backends, agentctl and the web app share. No Zod here.
export const BUILD_SHARES = ['off', 'person', 'everyone'] as const;
export type BuildShare = (typeof BUILD_SHARES)[number];

export const BUILD_SHARE_WORDS: Record<BuildShare, { title: string; detail: string }> = {
  off: { title: 'Off', detail: 'Nothing is stored or handed out.' },
  person: { title: 'Each person’s own agents', detail: 'A build is found only by its owner’s other agents.' },
  everyone: { title: 'Everyone who has the same code', detail: 'Anyone’s agent with the very same code can use it.' },
};

export const BUILD_KEY = /^[0-9a-f]{40,128}$/; // a hash of the source that went in
export const BUILD_REPO = /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/;
export const BUILD_NOTE_MAX = 200;
export const BUILD_NAME_MAX = 100;
export const BUILD_MAX_FILE = '1G';
export const BUILD_CLAIM_MS = 90 * 60_000;
export const BUILD_UNUSED_MS = 30 * 24 * 3_600_000;

// A file's name as it is stored and printed: its base name, only safe characters, never hidden.
export function buildFileName(path: string): string {
  const base = path.split(/[/\\]/).findLast(Boolean) ?? '';
  const safe = base
    .replace(/[^A-Za-z0-9._+-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(-BUILD_NAME_MAX);
  return safe || 'file';
}

// A note as it is stored and printed: one line, no control characters.
export const buildNote = (note: string): string =>
  note
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .trim()
    .slice(0, BUILD_NOTE_MAX);
