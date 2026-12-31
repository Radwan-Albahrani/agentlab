// What a run's chat hands over in its files (card.json, review.json), read once the chat's turn finished: a question
// for the owner, the thing asked for, or not that (missing; partial: a plan with words over their limits, or a work
// hand-over that leaves plan steps neither done nor moved to a new issue with a why). The completion guard: a run's
// work is taken only when it covers its plan, so a half-done PR is sent back with what it left, never sent to review.
// Work that changes no code is handed over as a result in words instead of a pull request. Nothing here is cut
// without saying so.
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

const CriterionFile = z.object({ text: z.string(), by_merge: z.boolean().catch(false) });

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
  // the work ends without a change to a repository, so without a pull request (never with parts)
  no_pr: z.boolean().catch(false),
  // what says the issue is done: each a sentence, or one the pull request being merged meets ("by_merge")
  done_when: z
    .array(z.unknown())
    .catch([])
    .transform((all) =>
      all.flatMap((one) => {
        const read = CriterionFile.safeParse(typeof one === 'string' ? { text: one } : one);
        return read.success && read.data.text.trim() ? [{ ...read.data, text: read.data.text.trim() }] : [];
      }),
    ),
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
  // '' and null are no pull request; anything else must name one
  pr: z.preprocess(
    (s) => (s === '' || s === null ? undefined : s),
    z
      .string()
      .refine((s) => shortPr(s) !== undefined)
      .optional(),
  ),
  result: z.string().trim().catch(''),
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
  if (plan.done_when.length > PLAN_COUNT.doneWhen)
    out.push(`there are ${plan.done_when.length} "done_when" sentences: at most ${PLAN_COUNT.doneWhen}`);
  plan.done_when.forEach((c, i) => {
    if (c.text.length > RUN_TEXT.criterion)
      out.push(`"done_when" ${i + 1} is ${c.text.length} characters: at most ${RUN_TEXT.criterion}`);
  });
  const all = [...plan.plan, ...plan.reasons, ...parts.map((p) => p.title)].join('').length;
  if (all > RUN_TEXT.plan) out.push(`the whole plan is ${all} characters: at most ${RUN_TEXT.plan}`);
  return out;
}

// `criteria`: its prompt asked for "done_when", so a plan without one is not whole.
export function readPlan(got: Record<string, unknown>, criteria = false): Handed<{ plan: PlanFile; parts: Part[] }> {
  const asked = question(got);
  if (asked) return { outcome: 'question', text: asked };
  const read = PlanFile.safeParse(got);
  if (!read.success) return { outcome: 'missing' };
  const parts = partsOf(read.data.plan, read.data.parts);
  const missing = tooLong(read.data, parts);
  if (criteria && !read.data.done_when.length) {
    missing.push('"done_when": 1 to 5 short, checkable sentences saying when the issue is done');
  }
  if (missing.length) return { outcome: 'partial', missing };
  // a plan split into pull requests ends with them
  const plain = parts.length ? { ...read.data, no_pr: false } : read.data;
  // with no pull request there is no merge to meet one
  const done_when = plain.no_pr ? plain.done_when.map((c) => ({ ...c, by_merge: false })) : plain.done_when;
  return { outcome: 'complete', plan: { ...plain, done_when }, parts };
}

export interface Work {
  pr: { repo: string; number: number; url: string } | null;
  result: string; // what a run without a pull request did or found ('' when it has one)
  moved: { step: number; issue: string; why: string }[];
  met: { n: number; met: string }[]; // the criteria it proves met, by their 1-based number
}

// One criterion's proof in a work hand-over.
const Met = z.object({ n: z.number().int().min(1), met: z.string().trim().min(1) });

export interface Ending {
  mayEnd?: boolean; // a "result" is taken in place of the pull request (a pull request named wins over it)
  criteria?: readonly { text: string }[]; // what says the issue is done, numbered from 1
  mayWait?: boolean; // the fix round was for CI alone: "waits" may say its failing checks wait for a person
}

// The proofs a hand-over gives for the criteria, and what is wrong with them (with `all`, one left out too).
export function readMet(
  got: Record<string, unknown>,
  criteria: readonly { text: string; met?: string }[],
  all: boolean, // every one not met yet needs its proof
): { met: { n: number; met: string }[]; missing: string[] } {
  const given = new Map<number, string>();
  const list = got['done_when'];
  for (const one of Array.isArray(list) ? list : []) {
    const read = Met.safeParse(one);
    if (read.success && read.data.n <= criteria.length) given.set(read.data.n, read.data.met);
  }
  const missing: string[] = [];
  const met: { n: number; met: string }[] = [];
  criteria.forEach((c, i) => {
    const proof = given.get(i + 1);
    if (proof === undefined) {
      if (all && !c.met) missing.push(`how "done_when" ${i + 1} is met ({"n": ${i + 1}, "met": "..."}): ${c.text}`);
    } else if (proof.length > RUN_TEXT.proof) {
      missing.push(`a shorter "met" for "done_when" ${i + 1}: at most ${RUN_TEXT.proof} characters`);
    } else met.push({ n: i + 1, met: proof });
  });
  return { met, missing };
}

// A work (or fix) hand-over against the plan steps the run must cover (1-based: its part's, or all). Missing names each
// step left uncovered as "n. its text", and the pull request when there is none. A fix needs `fixed`, not the steps.
// A result (no pull request) must also prove every criterion; a pull request's hand-over may prove some already.
export function readWork(
  got: Record<string, unknown>,
  plan: string[],
  covers: number[],
  kind: 'work' | 'fix',
  { mayEnd = false, criteria = [], mayWait = false }: Ending = {},
): Handed<Work> | { outcome: 'waits'; waits: string } {
  const asked = question(got);
  if (asked) return { outcome: 'question', text: asked };
  if (!Object.keys(got).length) return { outcome: 'missing' };
  const waits = typeof got['waits'] === 'string' ? got['waits'].trim() : '';
  if (mayWait && waits && got['fixed'] !== true) {
    if (waits.length <= RUN_TEXT.waits) return { outcome: 'waits', waits };
    return { outcome: 'partial', missing: [`a shorter "waits": at most ${RUN_TEXT.waits} characters`] };
  }
  const read = WorkFile.safeParse(got);
  const missing: string[] = [];
  const named = read.success ? read.data.pr : undefined;
  const result = mayEnd && kind === 'work' && read.success && named === undefined ? read.data.result : '';
  if (!named && !result) {
    const or = mayEnd ? ', or "result" (what was done or found) when nothing needs to change in a repository' : '';
    missing.push(`the pull request ("pr": "owner/repo#number", "pr_url")${or}`);
  }
  if (result.length > RUN_TEXT.result) {
    missing.push(`a "result" of at most ${RUN_TEXT.result} characters (yours is ${result.length})`);
  }
  const covered = new Map<number, Covered>();
  const wordy = new Set<number>(); // moved steps whose why is over its limit
  for (const s of read.success && (named || result) ? read.data.steps : []) {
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
  const proofs = readMet(got, criteria, Boolean(result));
  missing.push(...proofs.missing);
  if (missing.length || !read.success) return { outcome: 'partial', missing };
  const pr = named ? shortPr(named) : undefined;
  const moved = [...covered.values()].flatMap((c) =>
    'moved' in c ? [{ step: c.step, issue: c.moved, why: c.why }] : [],
  );
  return {
    outcome: 'complete',
    pr: pr ? { repo: pr.repo, number: pr.number, url: read.data.pr_url } : null,
    result,
    moved,
    met: proofs.met,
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
