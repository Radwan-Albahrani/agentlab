import { PULL_FIELDS, toColumns, type PullRow } from '@agentlab/platform/companion';
import type { PullInsert } from '../schema.ts';

// A pull request as its row: its own columns, and a column for each field of PULL_FIELDS.
export function pullInsert(p: PullRow): PullInsert {
  const { id, repo, number, updated, ...fields } = p;
  return { id, repo, number, updated, ...toColumns(PULL_FIELDS, fields) };
}
