// Every place two parsed values differ: a key one side lacks, a value of another type, or another value.
import { formatPath, type Path } from './paths.ts';

// A key or item that one side does not have.
export const ABSENT: unique symbol = Symbol('absent');
export type Side<T = unknown> = T | typeof ABSENT;

export interface Difference {
  path: Path;
  python: Side;
  ts: Side;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function diff(python: unknown, ts: unknown, path: Path = []): Difference[] {
  if (Object.is(python, ts)) return [];
  if (Array.isArray(python) && Array.isArray(ts)) {
    const out: Difference[] = [];
    for (let i = 0; i < Math.max(python.length, ts.length); i++) {
      const at = [...path, i];
      if (i >= python.length) out.push({ path: at, python: ABSENT, ts: ts[i] as unknown });
      else if (i >= ts.length) out.push({ path: at, python: python[i] as unknown, ts: ABSENT });
      else out.push(...diff(python[i], ts[i], at));
    }
    return out;
  }
  if (isRecord(python) && isRecord(ts)) {
    const out: Difference[] = [];
    const keys = [...new Set([...Object.keys(python), ...Object.keys(ts)])].sort();
    for (const k of keys) {
      const at = [...path, k];
      if (!(k in python)) out.push({ path: at, python: ABSENT, ts: ts[k] });
      else if (!(k in ts)) out.push({ path: at, python: python[k], ts: ABSENT });
      else out.push(...diff(python[k], ts[k], at));
    }
    return out;
  }
  return python === ts ? [] : [{ path, python, ts }];
}

export function show(v: Side): string {
  if (v === ABSENT) return '(absent)';
  if (v === undefined) return 'undefined';
  const text = JSON.stringify(v);
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

export function describe(d: Difference): string {
  return `${formatPath(d.path)}: python ${show(d.python)}, ts ${show(d.ts)}`;
}
