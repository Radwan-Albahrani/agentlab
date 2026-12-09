// A task's ledger items as rows of companion.db v2, and back: the one mapping the companion's saves and the v2 fold both
// use. Times are epoch seconds in the companion's records and ms in the rows.
import { ITEM_KINDS, ITEM_STATES } from '@agentlab/core/companion-model';
import type { ItemKind, ItemState } from '@agentlab/core/companion-model';
import type { Json, ledgerItems } from './tables.ts';

export type LedgerInsert = typeof ledgerItems.$inferInsert;
export type LedgerRow = typeof ledgerItems.$inferSelect;

// An item's fields that are columns of its row; the rest is its data.
const ITEM_COLUMNS = new Set(['id', 'kind', 'state', 'at', 'updated']);

const isKind = (v: unknown): v is ItemKind => ITEM_KINDS.includes(v as ItemKind);
const isState = (v: unknown): v is ItemState => ITEM_STATES.includes(v as ItemState);
const toMs = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) : null);

// A ledger item of task `taskId` as its row; undefined for one with no whole-number id or a kind or state no ledger
// names.
export function ledgerRow(taskId: string, item: Json, nowMs = Date.now()): LedgerInsert | undefined {
  const seq = Number(item['id']);
  const { kind, state } = item;
  if (!Number.isInteger(seq) || !isKind(kind) || !isState(state)) return undefined;
  const atMs = toMs(item['at']) ?? nowMs;
  return {
    id: `${taskId}#${seq}`,
    taskId,
    seq,
    kind,
    state,
    atMs,
    updatedMs: toMs(item['updated']) ?? atMs,
    data: Object.fromEntries(Object.entries(item).filter(([k]) => !ITEM_COLUMNS.has(k))),
  };
}

export function itemFromRow(row: LedgerRow): Json {
  return {
    ...row.data,
    id: String(row.seq),
    kind: row.kind,
    state: row.state,
    at: row.atMs / 1000,
    updated: row.updatedMs / 1000,
  };
}
