// A watch's confirm, merge and undo go through only with the owner's signed approval (@agentlab/platform/auth/approval):
// the hub's, or their channels service's for a button they pressed. Accounts checks it with the public keys mounted
// read-only from the host (env.approvers: hub.pub, chat.pub), so the agent's own chats, which share this app's files
// and key, can't make one. It must name this exact act and what it showed (the calls, or the reviewed commit), be
// fresh, and not have been used before. It is kept with what it approved and read again each time that is used.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lt } from 'drizzle-orm';
import {
  APPROVAL_MAX_AGE_S,
  buttonOf,
  partsOf,
  readApproval,
  type Approval,
  type Signer,
} from '@agentlab/platform/auth/approval';
import { watchApprovals } from '../../../../accounts/db/index.ts';
import type { Store } from './store.ts';

// The refusal of an approval for a button that showed something else than what the act would do now.
export const CHANGED = 'it changed since you saw it';

function publicKey(dir: string, by: Signer): string {
  try {
    return readFileSync(join(dir, `${by}.pub`), 'utf8');
  } catch {
    return '';
  }
}

// The approval in a token when the hub or the owner's channels service signed it, whenever that was; else null.
export function signedApproval(s: Store, token: string): Approval | null {
  return token ? readApproval(token, (by) => publicKey(s.ctx.env.approvers, by)) : null;
}

// '' when the approval lets this act through (and it is used up), else why not (CHANGED when it showed other things).
export function approvalRefused(
  s: Store,
  act: { id: string; action: string; hit?: string; seen: string },
  token: string,
): string {
  if (!token) return 'it carries no approval';
  const a = signedApproval(s, token);
  if (!a) return 'its approval is not signed by the hub or your chat';
  const got = partsOf(a.value);
  if (a.action !== buttonOf(act).action || got.id !== act.id || got.hit !== (act.hit ?? ''))
    return 'its approval is for something else';
  const now = s.ctx.now();
  if (Math.abs(now - a.at) > APPROVAL_MAX_AGE_S) return 'its approval ran out';
  if (got.seen !== act.seen) return CHANGED;
  s.db
    .delete(watchApprovals)
    .where(lt(watchApprovals.at, now - 2 * APPROVAL_MAX_AGE_S))
    .run();
  const fresh = s.db.insert(watchApprovals).values({ id: a.id, at: now }).onConflictDoNothing().run();
  return fresh.changes === 1 ? '' : 'its approval was used already';
}
