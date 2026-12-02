// JSON as Python's json.dumps writes it (ensure_ascii, its separators, `indent`): the hub's files keep the bytes the
// Python hub wrote, so a file the TypeScript hub rewrites reads the same to people and tools that diff it.

function text(s: string): string {
  return JSON.stringify(s).replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function walk(value: unknown, indent: number | undefined, depth: number): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return text(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : value > 0 ? 'Infinity' : 'NaN';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  const inner = indent === undefined ? '' : `\n${' '.repeat(indent * (depth + 1))}`;
  const outer = indent === undefined ? '' : `\n${' '.repeat(indent * depth)}`;
  const comma = indent === undefined ? ', ' : ',';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[${inner}${value.map((v) => walk(v, indent, depth + 1)).join(comma + inner)}${outer}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return '{}';
  const parts = entries.map(([k, v]) => `${text(k)}: ${walk(v, indent, depth + 1)}`);
  return `{${inner}${parts.join(comma + inner)}${outer}}`;
}

export function dumps(value: unknown, indent?: number): string {
  return walk(value, indent, 0);
}
