// A tool's answer read into numbers, with no model: its text parsed (JSON, or the first CSV table in it, as log tools
// often answer in Markdown), then the monitor's `read` applied. Anything that doesn't fit is a ReadError saying where.
import type { Path, Read } from './spec.ts';

export class ReadError extends Error {}

export interface Answer {
  isError?: boolean | undefined;
  content?: unknown;
  structuredContent?: unknown;
}

export interface Reading {
  groups: Record<string, number>; // '' when it isn't split by group
  samples: number; // the events behind it: the answer's sample count, else the events counted (0: unknown)
  link: string;
  rows: Record<string, unknown>[]; // a few rows as read, for the evidence pack (never sent to chat apps)
}

export function textOf(answer: Answer): string {
  const parts = Array.isArray(answer.content) ? answer.content : [];
  return parts
    .map((p: unknown) =>
      p && typeof p === 'object' && (p as { type?: unknown }).type === 'text'
        ? String((p as { text?: unknown }).text)
        : '',
    )
    .join('\n');
}

// One CSV line's fields (quotes as RFC 4180 has them).
export function csvLine(line: string): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      out.push(field);
      field = '';
    } else field += c;
  }
  out.push(field);
  return out;
}

function cell(text: string): unknown {
  const t = text.trim();
  if (t !== '' && Number.isFinite(Number(t))) return Number(t);
  return t;
}

// The first table in the text: the longest run of lines with the same number (two or more) of comma-separated fields,
// its first line the header.
export function csvRows(text: string): Record<string, unknown>[] {
  const lines = text.split('\n').map((l) => l.trimEnd());
  let best: string[][] = [];
  let run: string[][] = [];
  for (const line of lines) {
    const fields = line.includes(',') ? csvLine(line) : [];
    if (fields.length >= 2 && (run.length === 0 || fields.length === run[0]?.length)) run.push(fields);
    else {
      if (run.length > best.length) best = run;
      run = fields.length >= 2 ? [fields] : [];
    }
  }
  if (run.length > best.length) best = run;
  const [header, ...body] = best;
  if (!header) throw new ReadError('the answer has no CSV table');
  return body.map((fields) => Object.fromEntries(header.map((h, i) => [h.trim(), cell(fields[i] ?? '')])));
}

// The answer as data: its structured content, its text as JSON, or the JSON object in its text.
export function parsed(answer: Answer, format: Read['format']): unknown {
  const text = textOf(answer);
  if (answer.isError) throw new ReadError(`the tool answered an error: ${text.slice(0, 300)}`);
  if (format === 'csv') return csvRows(text);
  if (answer.structuredContent !== undefined) return answer.structuredContent;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.search(/[[{]/);
    if (start >= 0) {
      try {
        return JSON.parse(text.slice(start, Math.max(text.lastIndexOf('}'), text.lastIndexOf(']')) + 1));
      } catch {
        // not JSON either: said below
      }
    }
  }
  throw new ReadError(`the answer is not JSON: ${text.slice(0, 200)}`);
}

export function at(value: unknown, path: Path): unknown {
  let here = value;
  for (const key of path) {
    if (typeof key === 'number') here = Array.isArray(here) ? here[key] : undefined;
    else
      here =
        here && typeof here === 'object' && !Array.isArray(here) ? (here as Record<string, unknown>)[key] : undefined;
  }
  return here;
}

const shown = (path: Path) => path.map(String).join('.');

function number(v: unknown, where: string): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  if (!Number.isFinite(n)) throw new ReadError(`${where} is not a number (${String(JSON.stringify(v)).slice(0, 60)})`);
  return n;
}

function groupKey(v: unknown): string {
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

// The reading of a parsed answer.
export function extract(doc: unknown, read: Read): Reading {
  const link = read.link ? at(doc, read.link) : undefined;
  const given = read.samples ? number(at(doc, read.samples), `\`${shown(read.samples)}\``) : undefined;
  const base = { link: typeof link === 'string' ? link : '' };
  const samplesOf = (groups: Record<string, number>) =>
    given ?? (read.op === 'value' ? 0 : Object.values(groups).reduce((a, b) => a + b, 0));
  let rows: unknown;
  if (read.format === 'csv') rows = read.rows ? at(doc, read.rows) : doc;
  else if (read.rows) rows = at(doc, read.rows);
  if (rows === undefined) {
    if (!read.value) throw new ReadError('no rows and no value to read');
    const groups = { '': number(at(doc, read.value), `\`${shown(read.value)}\``) };
    return { ...base, groups, samples: samplesOf(groups), rows: [] };
  }
  if (!Array.isArray(rows)) throw new ReadError(`\`${read.rows ? shown(read.rows) : 'the table'}\` is not a list`);
  const groups: Record<string, number> = {};
  for (const [i, row] of rows.entries()) {
    const key = read.by ? groupKey(at(row, read.by)) : '';
    const v =
      read.op === 'count' || !read.value ? 1 : number(at(row, read.value), `row ${i}'s \`${shown(read.value)}\``);
    groups[key] = read.op === 'value' ? v : (groups[key] ?? 0) + v;
  }
  if (!rows.length && !read.by) groups[''] = 0;
  const kept = rows.slice(0, 20).filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object');
  return { ...base, groups, samples: samplesOf(groups), rows: kept };
}

export function readAnswer(answer: Answer, read: Read): Reading {
  return extract(parsed(answer, read.format), read);
}
