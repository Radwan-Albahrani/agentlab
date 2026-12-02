// The differences a port means to make, each with its reason; any other difference fails the case, and so does an
// expected difference that no longer happens (the list stays true).
import { describe, diff, show, type Difference, type Side } from './diff.ts';
import { covers, matches, parsePattern, type PatternSegment } from './paths.ts';

// A test of what one side holds there (ABSENT when it has nothing).
export type Check = (value: Side) => boolean;

export interface ExpectedDiff {
  path: string; // a pattern: body.agents[*].id, files["compose/*/docker-compose.yml"].services.queue, **.digest
  why: string;
  case?: string; // only in the comparison with this label; otherwise in any comparison of the file
  // What each side must hold: a value (compared deeply), ABSENT, or a Check. Set only on a path that names the value
  // itself, not a parent of it.
  python?: unknown;
  ts?: unknown;
}

interface Entry {
  spec: ExpectedDiff;
  pattern: PatternSegment[];
  hits: number;
}

function holds(expect: unknown, value: Side): boolean {
  if (expect === undefined) return true;
  if (typeof expect === 'function') return (expect as Check)(value);
  return diff(expect, value).length === 0;
}

function explains(e: Entry, d: Difference): boolean {
  if (e.spec.python === undefined && e.spec.ts === undefined) return covers(e.pattern, d.path);
  return matches(e.pattern, d.path) && holds(e.spec.python, d.python) && holds(e.spec.ts, d.ts);
}

function label(spec: ExpectedDiff): string {
  const sides = [
    spec.python === undefined ? '' : ` python ${typeof spec.python === 'function' ? '(test)' : show(spec.python)}`,
    spec.ts === undefined ? '' : ` ts ${typeof spec.ts === 'function' ? '(test)' : show(spec.ts)}`,
  ].join('');
  return `${spec.path}${spec.case ? ` [${spec.case}]` : ''}${sides} (${spec.why})`;
}

// Checks a service's list once, where it is written, so a typo fails at load rather than as a puzzling miss.
export function expectedDiffs(list: readonly ExpectedDiff[]): readonly ExpectedDiff[] {
  for (const spec of list) {
    if (!spec.why.trim()) throw new Error(`expected difference ${spec.path}: say why`);
    const pattern = parsePattern(spec.path);
    if ((spec.python !== undefined || spec.ts !== undefined) && pattern.at(-1)?.kind === 'deep')
      throw new Error(`expected difference ${spec.path}: a value check needs a path that ends at the value`);
  }
  return list;
}

export interface Parity {
  // The differences between the two sides that no expected entry explains, as lines.
  unexpected(label: string, python: unknown, ts: unknown): string[];
  // Fails unless the two sides are the same, apart from the expected differences.
  same(label: string, python: unknown, ts: unknown): void;
  // Fails when an expected difference never happened in any comparison (call it in afterAll).
  finish(): void;
}

export function parity(key: string, list: readonly ExpectedDiff[] = []): Parity {
  const entries: Entry[] = expectedDiffs(list).map((spec) => ({ spec, pattern: parsePattern(spec.path), hits: 0 }));
  const compared = new Set<string>();

  const unexpected = (caseLabel: string, python: unknown, ts: unknown): string[] => {
    compared.add(caseLabel);
    const mine = entries.filter((e) => e.spec.case === undefined || e.spec.case === caseLabel);
    const hitHere = new Set<Entry>();
    const out: string[] = [];
    for (const d of diff(python, ts)) {
      // every entry that explains it is counted, so a broad entry never hides a case's own one
      const by = mine.filter((e) => explains(e, d));
      for (const e of by) {
        e.hits++;
        hitHere.add(e);
      }
      if (!by.length) out.push(describe(d));
    }
    for (const e of mine) {
      if (e.spec.case === caseLabel && !hitHere.has(e))
        out.push(`expected difference did not happen: ${label(e.spec)}`);
    }
    return out;
  };

  return {
    unexpected,
    same(caseLabel, python, ts) {
      const problems = unexpected(caseLabel, python, ts);
      if (problems.length) {
        throw new Error(`${key} parity, ${caseLabel}:\n  ${problems.join('\n  ')}`);
      }
    },
    finish() {
      const stale = entries.filter((e) => e.hits === 0 && (e.spec.case === undefined || compared.has(e.spec.case)));
      const orphan = entries.filter((e) => e.spec.case !== undefined && !compared.has(e.spec.case));
      const lines = [
        ...stale.map((e) => `expected difference never happened: ${label(e.spec)}`),
        ...orphan.map((e) => `expected difference names a comparison that never ran: ${label(e.spec)}`),
      ];
      if (lines.length) throw new Error(`${key} parity:\n  ${lines.join('\n  ')}`);
    },
  };
}
