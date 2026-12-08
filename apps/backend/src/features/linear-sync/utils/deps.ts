// Where a board's Linear key is kept and how a call to Linear is made with it.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BoardRow } from '../../../docket/access.ts';
import { DocketError, type Ctx } from '../../../entry/docket/ctx.ts';
import { boardById } from '../../../docket/db/rows.ts';
import type { LinearApi } from '../linear.client.ts';

export interface LinearDeps {
  secrets: string; // the service's secrets folder: linear/<board>.key
  api: (key: string) => LinearApi;
  fetch?: typeof fetch; // Linear's file host and its upload addresses (global fetch when unset)
}

export function keyPath(deps: LinearDeps, board: string): string {
  return join(deps.secrets, 'linear', `${board}.key`);
}

export function keyOf(deps: LinearDeps, board: string): string {
  try {
    return readFileSync(keyPath(deps, board), 'utf8').trim();
  } catch {
    return '';
  }
}

// A deleted board's Linear key, gone with it.
export function dropKey(deps: LinearDeps, board: string): void {
  rmSync(keyPath(deps, board), { force: true });
}

export function apiFor(deps: LinearDeps, board: BoardRow): LinearApi {
  const key = keyOf(deps, board.id);
  if (!key) throw new DocketError('No Linear key: paste one in the board’s settings.');
  return deps.api(key);
}

export function fresh(ctx: Ctx, id: string): BoardRow {
  const b = boardById(ctx.db, id);
  if (!b) throw new DocketError('No such board.', 404);
  return b;
}
