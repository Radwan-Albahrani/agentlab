// What every Docket route shares: the ETag check and a DocketError as the refusal people see.
import { refuse } from '@agentlab/platform/rpc/fastify';
import { DocketError } from '../ctx.ts';

// Whether an If-None-Match names this version (weak or strong, alone or in a list).
export function unchanged(asked: string | undefined, version: string): boolean {
  if (!asked) return false;
  return asked.split(',').some((tag) => tag.trim().replace(/^W\//, '') === `"${version}"` || tag.trim() === '*');
}

export async function guarded<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof DocketError) throw refuse(error.status, error.message, error.offer);
    throw error;
  }
}
