import {
  ITEM_FIELDS,
  LINE_FIELDS,
  TASK_FIELDS,
  fromColumns,
  toColumns,
  type Json,
  type LedgerRow,
  type LineRow,
} from '@agentlab/platform/companion';
import type { CardRow, ledgerItems, tasks, thread } from '@/features/tasks/schema.ts';

export type ItemInsert = typeof ledgerItems.$inferInsert;
export type LineInsert = typeof thread.$inferInsert;
export type TaskInsert = typeof tasks.$inferInsert;

// A card's columns to write on its task's row (all but the row's id).
export function cardColumns(card: CardRow): Omit<CardRow, 'id'> {
  const { id: _id, ...columns } = card;
  return columns;
}

// A task's record as its columns.
export function recordColumns(record: Json): Partial<TaskInsert> {
  return toColumns(TASK_FIELDS, record);
}

// The record a task's row holds.
export function recordOf(row: typeof tasks.$inferSelect): Json {
  return fromColumns(TASK_FIELDS, row);
}

// A ledger item's row as the table holds it.
export function itemInsert(row: LedgerRow): ItemInsert {
  const { data, ...own } = row;
  return { ...own, ...toColumns(ITEM_FIELDS, data) };
}

// A thread line as its row.
export function lineInsert(row: LineRow, updated: number): LineInsert {
  const { data, ...own } = row;
  return { ...own, ...toColumns(LINE_FIELDS, data), updated };
}
