// Where a difference is, as segments ('body', 'agents', 0, 'id') and as text: body.agents[0].id, files["a/b.yml"].x.
export type Segment = string | number;
export type Path = readonly Segment[];

const PLAIN = /^[A-Za-z_$][\w$-]*$/;

export function formatPath(path: Path): string {
  let out = '';
  for (const s of path) {
    if (typeof s === 'number') out += `[${s}]`;
    else if (PLAIN.test(s)) out += out ? `.${s}` : s;
    else out += `[${JSON.stringify(s)}]`;
  }
  return out || '(root)';
}

// A pattern segment: a key or index to match exactly, a key glob ('agent-*'), '*' (any one segment) or '**' (any run).
export type PatternSegment =
  { kind: 'any' } | { kind: 'deep' } | { kind: 'index'; index: number } | { kind: 'key'; re: RegExp };

function keyGlob(text: string): RegExp {
  const escaped = text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

// Parses the text form back into segments: a.b[0]["c.yml"].*.**; [*] is any index, a bare * any key or index.
export function parsePattern(text: string): PatternSegment[] {
  const out: PatternSegment[] = [];
  let i = 0;
  const word = (): string => {
    const start = i;
    while (i < text.length && text[i] !== '.' && text[i] !== '[') i++;
    return text.slice(start, i);
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '.') {
      i++;
      continue;
    }
    if (c === '[') {
      const end = text[i + 1] === '"' ? closingQuote(text, i + 1) + 1 : text.indexOf(']', i);
      if (end < 0 || text[end] !== ']') throw new Error(`pattern ${text}: unclosed [ at ${i}`);
      const inner = text.slice(i + 1, end);
      i = end + 1;
      if (inner === '*') out.push({ kind: 'any' });
      else if (/^\d+$/.test(inner)) out.push({ kind: 'index', index: Number(inner) });
      else if (inner.startsWith('"')) out.push({ kind: 'key', re: keyGlob(JSON.parse(inner) as string) });
      else throw new Error(`pattern ${text}: [${inner}] is neither an index, [*] nor a quoted key`);
      continue;
    }
    const w = word();
    if (w === '**') out.push({ kind: 'deep' });
    else if (w === '*') out.push({ kind: 'any' });
    else out.push({ kind: 'key', re: keyGlob(w) });
  }
  return out;
}

function closingQuote(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i;
  }
  throw new Error(`pattern ${text}: unclosed quote at ${open}`);
}

function segmentMatches(p: PatternSegment, s: Segment): boolean {
  switch (p.kind) {
    case 'any':
      return true;
    case 'index':
      return s === p.index;
    case 'key':
      return typeof s === 'string' && p.re.test(s);
    case 'deep':
      return false;
  }
}

// True when the pattern names this path (a '**' also matches nothing at all).
export function matches(pattern: readonly PatternSegment[], path: Path): boolean {
  const go = (pi: number, si: number): boolean => {
    if (pi === pattern.length) return si === path.length;
    const p = pattern[pi];
    if (p === undefined) return false;
    if (p.kind === 'deep') {
      for (let k = si; k <= path.length; k++) if (go(pi + 1, k)) return true;
      return false;
    }
    const s = path[si];
    return s !== undefined && segmentMatches(p, s) && go(pi + 1, si + 1);
  };
  return go(0, 0);
}

// True when the pattern names this path or a path inside it (an entry for "body.agent" covers body.agent.id).
export function covers(pattern: readonly PatternSegment[], path: Path): boolean {
  for (let n = path.length; n >= 0; n--) if (matches(pattern, path.slice(0, n))) return true;
  return false;
}
