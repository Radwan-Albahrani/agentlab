// Where a board's Linear key is kept and how a call to Linear is made with it.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Context } from 'effect';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import type { BoardRow } from '@/features/boards/index.ts';
import type { LinearApi } from '@/features/linear/linear.client.ts';
import type { LinearStore } from '@/features/linear/repository.ts';

export interface LinearDeps {
  secrets: string; // the service's secrets folder: linear/<board>.key
  api: (key: string) => LinearApi;
  fetch?: typeof fetch; // Linear's file host and its upload addresses (global fetch when unset)
}

// How the service reaches Linear, as the service layer takes it.
export class LinearAccess extends Context.Service<LinearAccess, LinearDeps>()('docket/LinearAccess') {}

// What a pull or a push works with: how Linear is reached and the feature's own rows.
export interface LinearEnv extends LinearDeps {
  store: LinearStore;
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
  const b = ctx.boards.byId(id);
  if (!b) throw new DocketError('No such board.', 404);
  return b;
}
