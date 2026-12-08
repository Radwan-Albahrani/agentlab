// The JSON API the web app calls: one table, each route with the display keys it needs ('{0}' is the first path group)
// and its handler. Only this module, ctx.ts and display.ts decide what is shown.
import type { Ctx } from './ctx.ts';
import { inScope } from './ctx.ts';
import { companions, ids } from './cluster.ts';
import { visible } from './utils/display.ts';
import type { View } from './screens/common.ts';

export type Method = 'GET' | 'POST';
export type Json = Record<string, unknown>;
// (view, path groups, query or body) -> the JSON answer (a POST's: the toast text, or the data it asked for)
export type Handler = (v: View, m: string[], input: Json) => unknown;

export interface Route {
  method: Method;
  pattern: RegExp; // the whole path
  keys: readonly string[]; // display keys it needs; none for the shell's own routes
  handler: Handler;
}

export class NotFound extends Error {
  override readonly name = 'NotFound';
}

export class Forbidden extends Error {
  override readonly name = 'Forbidden';
}

export function route(method: Method, path: string, keys: string | readonly string[] | null, handler: Handler): Route {
  return {
    method,
    pattern: new RegExp(`^${path}$`),
    keys: keys === null ? [] : typeof keys === 'string' ? [keys] : keys,
    handler,
  };
}

// The keys a route names for the agent or companion in its path: the agent or companion itself, and its owner's alone.
export const OWN = (extra: string[] = []): string[] => ['agent:{0}', 'own.{0}', ...extra];
export const COMPANION_OWN = (extra: string[] = []): string[] => ['companion:{0}', 'owncompanion.{0}', ...extra];

function known(ctx: Ctx, key: string, groups: string[]): boolean {
  const first = groups[0] ?? '';
  if (key === 'agent:{0}' || key === 'own.{0}') return ids(ctx.cluster).includes(first);
  if (key === 'companion:{0}' || key === 'owncompanion.{0}') return companions(ctx.cluster).has(first);
  return true;
}

// (handler, groups) for a route this person may use; NotFound or Forbidden otherwise.
export function resolve(table: readonly Route[], ctx: Ctx, method: Method, path: string): [Handler, string[]] {
  for (const r of table) {
    if (r.method !== method) continue;
    const m = r.pattern.exec(path);
    if (!m) continue;
    const groups = m.slice(1).map((g: string | undefined) => g ?? '');
    for (const key of r.keys) {
      const k = key.replace(/\{(\d)\}/g, (_, i: string) => groups[Number(i)] ?? '');
      if (!known(ctx, key, groups) || !visible(ctx.cluster, k, ctx.display)) throw new NotFound();
      if (!inScope(ctx, k)) throw new Forbidden();
    }
    return [r.handler, groups];
  }
  throw new NotFound();
}
