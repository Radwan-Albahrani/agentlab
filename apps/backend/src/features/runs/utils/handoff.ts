// What a run's chat hands over in its files (card.json, review.json), read once the chat's turn finished: a question
// for the owner, the thing asked for, or not that (missing; partial: a plan with words over their limits, or a work
// hand-over that leaves plan steps neither done nor moved to a new issue with a why). The completion guard: a run's
// work is taken only when it covers its plan, so a half-done PR is sent back with what it left, never sent to review.
// Nothing here is cut without saying so.
import { ASK_MAX } from '@agentlab/core/docket-link';
import { PLAN_COUNT, RUN_TEXT } from '@agentlab/core/docket-model';
import { COMPLEXITY } from '@agentlab/core/models';
import { shortPr } from '@agentlab/core/pull-rules';
import { clipWords } from '@agentlab/core/text-rules';
import { escalationsOf, type Escalation } from '@agentlab/platform/review/triage';
import { z } from 'zod';

const text = (n: number) => z.string().trim().min(1).max(n);
const strings = z
  .array(z.unknown())
  .catch([])
  .transform((xs) => xs.filter((x): x is string => typeof x === 'string' && x.trim() !== ''));

export const PlanFile = z.object({
  plan: z
    .array(z.unknown())
    .min(1)
    .transform((xs) => xs.map(String)),
  risk: z.enum(['low', 'normal', 'high']).catch('normal'),
  reasons: strings,
  touches: strings,
  // a plan that needs more than one PR: its steps (1-based) in parts, each a PR; part 1 is this run's
  parts: z
    .array(
      z.object({
        title: z.string().trim().min(1),
        steps: z.array(z.number().int().min(1)).min(1),
        complexity: z.enum(COMPLEXITY).optional().catch(undefined),
      }),
    )
    .optional()
    .catch(undefined),
  // how hard the work is, apart from its risk (missing or odd: normal), and the steps that are of another size
  complexity: z.enum(COMPLEXITY).catch('normal'),
  complexity_why: z
    .string()
    .catch('')
    .transform((s) => clipWords(s.trim(), 120)),
  mechanical: z.boolean().catch(false),
  step_complexity: z
    .record(z.string(), z.unknown())
    .catch({})
    .transform((all) =>
      Object.fromEntries(
        Object.entries(all).flatMap(([step, size]) => {
          const read = z.enum(COMPLEXITY).safeParse(size);
          return read.success ? [[step, read.data] as const] : [];
        }),
      ),
    ),
});
export type PlanFile = z.infer<typeof PlanFile>;
export const Part = z.object({
  title: z.string(),
  steps: z.array(z.number()),
  complexity: z.enum(COMPLEXITY).optional(),
});
export type Part = z.infer<typeof Part>;

// One plan step in a work hand-over: done, or moved to a new Docket issue (its identifier) with why.
const Covered = z.union([
  z.object({ step: z.number().int().min(1), done: z.literal(true) }),
  z.object({ step: z.number().int().min(1), moved: text(40), why: z.string().trim().min(1) }),
]);
export type Covered = z.infer<typeof Covered>;

const WorkFile = z.object({
  pr: z.string().refine((s) => shortPr(s) !== undefined),
  pr_url: z.string().max(500).catch(''),
  steps: z.array(z.unknown()).catch([]),
  fixed: z.boolean().optional().catch(undefined),
});

export const Finding = z.object({
  title: z.string().catch(''),
  path: z.string().catch(''),
  line: z.union([z.string(), z.number()]).transform(String).catch(''),
  body: z.string().catch(''),
});
const ReviewFile = z.object({
  verdict: z.enum(['approve', 'changes']),
  summary: z
    .string()
    .catch('')
    .transform((s) => clipWords(s, RUN_TEXT.summary)),
  findings: z.array(z.unknown()).catch([]),
  advised: z.number().catch(0),
  escalations: z.unknown().catch([]),
});
export type Finding = z.infer<typeof Finding>;

export type Handed<T> =
  | { outcome: 'question'; text: string }
  | { outcome: 'missing' }
  | { outcome: 'partial'; missing: string[] }
  | ({ outcome: 'complete' } & T);

// Why the chat asks for a stronger model ('' : it does not).
export function askedStronger(got: Record<string, unknown>): string {
  const why = got['escalate'];
  return why === true ? 'it needs more' : typeof why === 'string' ? clipWords(why.trim(), 300) : '';
}

function question(got: Record<string, unknown>): string {
  const asked = got['question'];
  return typeof asked === 'string' ? clipWords(asked.trim(), ASK_MAX) : '';
}

// A plan's parts, when they split every step into two or more parts exactly once; [] when it is one PR.
export function partsOf(plan: string[], parts: Part[] | undefined): Part[] {
  if (!parts || parts.length < 2) return [];
  const all = parts.flatMap((p) => p.steps);
  const once = new Set(all).size === all.length && all.length === plan.length;
  return once && all.every((s) => s <= plan.length) ? parts : [];
}

// What makes a plan too long to keep, each named so the chat can shorten it.
function tooLong(plan: PlanFile, parts: Part[]): string[] {
  const out: string[] = [];
  const lists = [
    ['step', 'steps', plan.plan, PLAN_COUNT.steps, RUN_TEXT.step],
    ['reason', 'reasons', plan.reasons, PLAN_COUNT.reasons, RUN_TEXT.reason],
    ['touches entry', 'touches entries', plan.touches, PLAN_COUNT.touches, RUN_TEXT.touch],
  ] as const;
  for (const [one, many, items, count, max] of lists) {
    if (items.length > count) out.push(`there are ${items.length} ${many}: at most ${count}`);
    items.forEach((s, i) => {
      if (s.length > max) out.push(`${one} ${i + 1} is ${s.length} characters: at most ${max}`);
    });
  }
  parts.forEach((p, i) => {
    if (p.title.length > RUN_TEXT.title)
      out.push(`the title of part ${i + 1} is ${p.title.length} characters: at most ${RUN_TEXT.title}`);
  });
  const all = [...plan.plan, ...plan.reasons, ...parts.map((p) => p.title)].join('').length;
  if (all > RUN_TEXT.plan) out.push(`the whole plan is ${all} characters: at most ${RUN_TEXT.plan}`);
  return out;
}

export function readPlan(got: Record<string, unknown>): Handed<{ plan: PlanFile; parts: Part[] }> {
  const asked = question(got);
  if (asked) return { outcome: 'question', text: asked };
  const read = PlanFile.safeParse(got);
  if (!read.success) return { outcome: 'missing' };
  const parts = partsOf(read.data.plan, read.data.parts);
  const missing = tooLong(read.data, parts);
  if (missing.length) return { outcome: 'partial', missing };
  return { outcome: 'complete', plan: read.data, parts };
}

export interface Work {
  pr: { repo: string; number: number; url: string };
  moved: { step: number; issue: string; why: string }[];
}

// A work (or fix) hand-over against the plan steps the run must cover (1-based: its part's, or all). Missing names each
// step left uncovered as "n. its text", and the pull request when there is none. A fix needs `fixed`, not the steps.
export function readWork(
  got: Record<string, unknown>,
  plan: string[],
  covers: number[],
  kind: 'work' | 'fix',
): Handed<Work> {
  const asked = question(got);
  if (asked) return { outcome: 'question', text: asked };
  if (!Object.keys(got).length) return { outcome: 'missing' };
  const read = WorkFile.safeParse(got);
  const missing: string[] = [];
  if (!read.success) missing.push('the pull request ("pr": "owner/repo#number", "pr_url")');
  const covered = new Map<number, Covered>();
  const wordy = new Set<number>(); // moved steps whose why is over its limit
  for (const s of read.success ? read.data.steps : []) {
    const one = Covered.safeParse(s);
    if (!one.success) continue;
    if ('why' in one.data && one.data.why.length > RUN_TEXT.reason) wordy.add(one.data.step);
    else covered.set(one.data.step, one.data);
  }
  if (kind === 'work') {
    for (const n of covers) {
      if (covered.has(n)) continue;
      const why = wordy.has(n) ? ` (its "why" is over ${RUN_TEXT.reason} characters: shorten it)` : '';
      missing.push(`${n}. ${plan[n - 1] ?? ''}`.trim() + why);
    }
  } else if (read.success && read.data.fixed !== true) missing.push('"fixed": true once the findings are fixed');
  if (missing.length || !read.success) return { outcome: 'partial', missing };
  const pr = shortPr(read.data.pr);
  const moved = [...covered.values()].flatMap((c) =>
    'moved' in c ? [{ step: c.step, issue: c.moved, why: c.why }] : [],
  );
  return {
    outcome: 'complete',
    pr: { repo: pr?.repo ?? '', number: pr?.number ?? Number.NaN, url: read.data.pr_url },
    moved,
  };
}

export interface Review {
  verdict: 'approve' | 'changes';
  summary: string;
  findings: Finding[];
  advised: number;
  escalations: Escalation[]; // every climb to the deep tier or the top model, with who asked and why
}

export function readReview(got: Record<string, unknown>): Handed<Review> {
  const read = ReviewFile.safeParse(got);
  if (!read.success) return { outcome: 'missing' };
  const findings = read.data.findings.flatMap((f) => {
    const one = Finding.safeParse(f);
    return one.success ? [one.data] : [];
  });
  return {
    outcome: 'complete',
    ...read.data,
    findings,
    advised: Math.trunc(read.data.advised),
    escalations: escalationsOf(read.data.escalations),
  };
}

// The steps of the plan this run covers: part 1's when it splits, else every step.
export function coveredBy(plan: string[], parts: Part[]): number[] {
  return parts[0]?.steps ?? plan.map((_, i) => i + 1);
}
