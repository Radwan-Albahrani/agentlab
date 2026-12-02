// Making two answers comparable before diffing: values that differ on every run (times, random ids, digests) and lists
// whose order means nothing.
import { matches, parsePattern, type Path, type PatternSegment } from './paths.ts';

function walk(value: unknown, path: Path, visit: (v: unknown, path: Path) => unknown): unknown {
  const inner = Array.isArray(value)
    ? value.map((v, i) => walk(v, [...path, i], visit))
    : typeof value === 'object' && value !== null
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, [...path, k], visit)]))
      : value;
  return visit(inner, path);
}

function patterns(list: readonly string[]): PatternSegment[][] {
  return list.map(parsePattern);
}

// A copy with every value at these paths replaced (where it exists), so "a timestamp" compares equal to another.
export function redact(value: unknown, paths: readonly string[], replacement: unknown = '<redacted>'): unknown {
  const ps = patterns(paths);
  return walk(value, [], (v, path) => (ps.some((p) => matches(p, path)) ? replacement : v));
}

// A copy with the arrays at these paths sorted, by a field of their items or by their JSON.
export function sortLists(value: unknown, paths: readonly string[], by?: string): unknown {
  const ps = patterns(paths);
  const keyOf = (item: unknown): string => {
    const v = by && typeof item === 'object' && item !== null ? (item as Record<string, unknown>)[by] : item;
    return v === undefined ? '' : JSON.stringify(v);
  };
  return walk(value, [], (v, path) =>
    Array.isArray(v) && ps.some((p) => matches(p, path))
      ? [...(v as unknown[])].sort((a, b) => keyOf(a).localeCompare(keyOf(b)))
      : v,
  );
}

// A copy with these paths left out altogether.
export function omit(value: unknown, paths: readonly string[]): unknown {
  const ps = patterns(paths);
  const drop = Symbol('drop');
  return walk(value, [], (v, path) => {
    if (path.length && ps.some((p) => matches(p, path))) return drop;
    if (Array.isArray(v)) return (v as unknown[]).filter((x) => x !== drop);
    if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== drop));
    return v;
  });
}
