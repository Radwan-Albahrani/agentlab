// A watch's confirm, merge and undo go through only with the owner's signed approval (@agentlab/contracts/approval):
// the hub's, or their channels service's for a button they pressed. Accounts checks it with the public keys mounted
// read-only from the host (env.approvers: hub.pub, chat.pub), so the agent's own chats, which share this app's files
// and key, can't make one. It must name this exact act, be fresh, and not have been used before.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lt } from 'drizzle-orm';
import { APPROVAL_MAX_AGE_S, buttonOf, readApproval, type Signer } from '@agentlab/contracts/approval';
import { watchApprovals } from '../db/index.ts';
import type { Store } from './store.ts';

export const GATED = ['confirm', 'merge', 'undo'] as const;

function publicKey(dir: string, by: Signer): string {
  try {
    return readFileSync(join(dir, `${by}.pub`), 'utf8');
  } catch {
    return '';
  }
}

// '' when the approval lets this act through (and it is used up), else why not.
export function approvalRefused(s: Store, act: { id: string; action: string; hit?: string }, token: string): string {
  if (!token) return 'it carries no approval';
  const a = readApproval(token, (by) => publicKey(s.ctx.env.approvers, by));
  if (!a) return 'its approval is not signed by the hub or your chat';
  const want = buttonOf(act);
  if (a.action !== want.action || a.value !== want.value) return 'its approval is for something else';
  const now = s.ctx.now();
  if (Math.abs(now - a.at) > APPROVAL_MAX_AGE_S) return 'its approval ran out';
  s.db
    .delete(watchApprovals)
    .where(lt(watchApprovals.at, now - 2 * APPROVAL_MAX_AGE_S))
    .run();
  const fresh = s.db.insert(watchApprovals).values({ id: a.id, at: now }).onConflictDoNothing().run();
  return fresh.changes === 1 ? '' : 'its approval was used already';
}
