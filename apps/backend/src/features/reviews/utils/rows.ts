// A review task's review as its row of companion.db's reviews table, and back: the one mapping the companion's saves use.
import type { Json } from '@agentlab/platform/companion/tables';
import type { reviews } from '@/features/reviews/schema.ts';

export type ReviewInsert = typeof reviews.$inferInsert;
export type ReviewRow = typeof reviews.$inferSelect;

const REVIEW_TEXT = ['repo', 'url', 'head', 'rereview', 'author', 'title', 'published', 'summary'] as const;

// A task's review as its row: each field it has, the rest null.
export function reviewRow(taskId: string, review: Json): ReviewInsert {
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : null);
  const blob = (v: unknown) => (typeof v === 'object' && v !== null ? (v as Json) : null);
  const row: ReviewInsert = {
    taskId,
    reviewId: text(review['id']),
    number: int(review['number']),
    installation: int(review['installation']),
    askedBy: Array.isArray(review['asked_by']) ? (review['asked_by'] as string[]) : null,
    plan: blob(review['plan']),
    counts: blob(review['counts']),
    detail: blob(review['detail']),
  };
  for (const f of REVIEW_TEXT) row[f] = text(review[f]);
  return row;
}

// The review a row holds, with only the fields it has.
export function reviewFromRow(row: ReviewRow): Json {
  const fields: Json = {
    id: row.reviewId,
    number: row.number,
    installation: row.installation,
    asked_by: row.askedBy,
    plan: row.plan,
    counts: row.counts,
    detail: row.detail,
  };
  for (const f of REVIEW_TEXT) fields[f] = row[f];
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined));
}
