// How to call an agent's Accounts app, with its key from `keys` (agentctl's <data>/secrets/accounts: <id>.key).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KEY_HEADER, PORT } from '@agentlab/core/accounts';

export const TIMEOUT_MS = 2_000;

export function accountsAt(keys: string, agentId: string, upstream: string) {
  const key = /^[\w-]+$/.test(agentId) ? readFileSync(join(keys, `${agentId}.key`), 'utf8').trim() : '';
  return { base: `${upstream.replace(/\/+$/, '')}:${PORT}`, timeoutMs: TIMEOUT_MS, headers: { [KEY_HEADER]: key } };
}
