// Who reads a secret besides root, and a new secret made private from the start.
import { CHANNELS_UID } from '@agentlab/core/channels';
import { closeSync, fchownSync, openSync, writeSync } from 'node:fs';

export const COMPANION_UID = 1000; // the companion containers' user, who reads its secrets

// Who reads a secret besides root: a companion's own, or the channels service a channel's.
export function ownerOf(name: string): number | undefined {
  if (name.startsWith('companions/')) return COMPANION_UID;
  return name.startsWith('channels/') ? CHANNELS_UID : undefined;
}

// A new secret, private from the start: 0600, and its reader's own.
export function create0600(path: string, text: string, owner: number | undefined): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    if (owner !== undefined && process.getuid?.() === 0) fchownSync(fd, owner, owner);
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}
