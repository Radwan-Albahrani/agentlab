import { describe, expect, test } from 'bun:test';
import { lead } from '#backend/src/features/reviews/utils/prompts.ts';
import type { Facts } from '#backend/src/features/reviews/utils/pulls.ts';
import { closing } from '#backend/src/features/reviews/utils/report.ts';
import {
  SIZES,
  choose,
  detailLine,
  everything,
  fixed,
  judge,
  ladder,
  ladderLine,
  modelsLine,
  parse,
  parseVerdict,
  Plan,
  prompt,
  sizePrompt,
  type Ask,
  type Judgement,
  type Pick,
  type Sized,
  type Size,
} from '@agentlab/platform/review/triage';

const scale = { option: 'effort', levels: ['low', 'medium', 'high'], default: 'medium' };
const MODELS = {
  quick: { model: 'm-haiku', effort: scale, level: null },
  standard: { model: 'm-sonnet', effort: scale, level: null },
  deep: { model: 'm-opus', effort: scale, level: null },
};

function facts(files: [path: string, add: number, del?: number, status?: string][] = [['src/a.ts', 3, 1]]): Facts {
  return {
    installation: 1,
    repo: 'example/app',
    number: 7,
    title: 'Fix the thing',
    body: 'Details here',
    url: 'https://example.com/pr/7',
    author: 'someone',
    state: 'open',
    draft: false,
    head: 'a'.repeat(40),
    head_ref: 'fix/thing',
    fork: false,
    base: 'b'.repeat(40),
    repo_id: 1,
    base_ref: 'main',
    files: files.map(([path, additions, deletions = 0, status = 'modified']) => ({
      path,
      status,
      additions,
      deletions,
    })),
    changed: files.length,
    threads: [],
    bot: 'leafy',
  };
}

const said = (complexity: Size, over: Partial<Judgement> = {}): Judgement => ({
  complexity,
  risk: false,
  guard: false,
  runnable: true,
  removes: false,
  sure: true,
  ...over,
});

const sized = (complexity: Size, over: Partial<Sized> = {}): Sized => ({
  complexity,
  risk: false,
  guard: false,
  runnable: true,
  removes: false,
  needsDeep: false,
  ...over,
});

const pk = (p: Pick): string => `${p.model}/${p.effort}`;
const lanesOf = (p: Plan): string => p.lanes.map((l) => `${l.id}:${pk(l)}`).join(' ');
const answer =
  '{"complexity": "small", "risk": true, "guard": false, "runnable": false, "removes": false, "sure": true}';
const verdict = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    complexity: 'medium',
    risk: false,
    guard: false,
    runnable: true,
    removes: false,
    lead: 'standard',
    ...over,
  });

describe('reading the models', () => {
  test("Haiku's answer is one JSON object, bare or fenced", () => {
    expect(parse(answer)).toEqual({
      complexity: 'small',
      risk: true,
      guard: false,
      runnable: false,
      removes: false,
      sure: true,
    });
    expect(parse(`Here you go:\n\`\`\`json\n${answer}\n\`\`\``)).toEqual(parse(answer));
  });

  test.each([
    ['', 'nothing'],
    ['standard', 'a word'],
    ['{not json}', 'broken JSON'],
    [
      '{"complexity": "huge", "risk": false, "guard": false, "runnable": true, "removes": false, "sure": true}',
      'an unknown size',
    ],
    [
      '{"complexity": "small", "risk": "maybe", "guard": false, "runnable": true, "removes": false, "sure": true}',
      'a risk that is no boolean',
    ],
    ['{"complexity": "small", "risk": false, "guard": false, "runnable": true, "removes": false}', 'no "sure"'],
    ['{"complexity": "small", "risk": false, "runnable": true, "removes": false, "sure": true}', 'no "guard"'],
    ['{"complexity": "small", "risk": false}', 'missing fields'],
    [
      '{"complexity": "small", "risk": false, "guard": false, "runnable": true, "removes": false, "sure": true, "x": 1}',
      'an unknown key',
    ],
  ])('%j is no Haiku answer (%s)', (text) => {
    expect(parse(text)).toBeNull();
  });

  test("Sonnet's answer says who leads, and is as strict", () => {
    expect(parseVerdict(verdict())).toEqual({
      complexity: 'medium',
      risk: false,
      guard: false,
      runnable: true,
      removes: false,
      lead: 'standard',
    });
    expect(parseVerdict(verdict({ lead: 'deep' }))?.lead).toBe('deep');
    expect(parseVerdict(verdict({ lead: 'quick' }))).toBeNull();
    expect(parseVerdict(verdict({ sure: true }))).toBeNull();
    expect(parseVerdict(answer)).toBeNull();
    expect(parseVerdict('no idea')).toBeNull();
  });

  test('the first prompt carries the PR facts and no code', () => {
    const p = prompt(facts([['src/auth/login.ts', 10, 2]]));
    expect(p).toContain('Fix the thing');
    expect(p).toContain('modified src/auth/login.ts (+10 -2)');
    expect(p).toContain('Paths that look like auth, security, migrations, payments, infra or CI: src/auth/login.ts');
    expect(p).toContain('"complexity"');
    expect(p).toContain('"guard"');
    expect(p).toContain('"sure"');
    expect(p).not.toContain('Diff:');
  });

  test('the second prompt adds the diff and asks who can lead', () => {
    const p = sizePrompt(facts(), '--- src/a.ts\n@@ -1 +1 @@\n-old\n+new\n');
    expect(p).toContain('Fix the thing');
    expect(p).toContain('Diff:\n--- src/a.ts');
    expect(p).toContain('+new');
    expect(p).toContain('"lead": "standard" | "deep"');
    expect(p).not.toContain('"sure"');
  });
});

describe("what the files add to a model's answer", () => {
  test('it may size a PR up from its files, never down', () => {
    expect(judge(facts([['a.ts', 5]]), said('large')).complexity).toBe('large');
    expect(judge(facts([['a.ts', 500]]), said('trivial')).complexity).toBe('medium');
    expect(judge(facts([['a.ts', 2000]]), said('small')).complexity).toBe('large');
    expect(judge(facts([['a.ts', 60]]), said('trivial')).complexity).toBe('small');
    const many = Array.from({ length: 31 }, (_, i): [string, number] => [`f${i}.ts`, 1]);
    expect(judge(facts(many), said('trivial')).complexity).toBe('large');
  });

  test('security, secrets and data paths guard the PR whatever the model said', () => {
    for (const path of [
      'src/auth/token.ts',
      'src/security/csp.ts',
      'config/secrets.ts',
      'src/crypto/hash.ts',
      'db/migrations/001.sql',
      'schema.sql',
      '.env.production',
    ]) {
      const j = judge(facts([[path, 1]]), said('trivial'));
      expect([path, j.guard, j.risk]).toEqual([path, true, true]);
    }
    expect(judge(facts([['src/authors.ts', 1]]), said('trivial')).guard).toBe(false);
    expect(judge(facts([['src/a.ts', 1]]), said('trivial', { guard: true })).guard).toBe(true);
  });

  test('payments, infra and CI paths make it risky but do not guard it', () => {
    for (const path of ['billing/invoice.ts', '.github/workflows/ci.yml', 'infra/main.tf', 'Dockerfile']) {
      const j = judge(facts([[path, 1]]), said('trivial'));
      expect([path, j.risk, j.guard]).toEqual([path, true, false]);
    }
    expect(judge(facts([['src/a.ts', 1]]), said('trivial', { risk: true })).risk).toBe(true);
    expect(judge(facts([['src/a.ts', 1]]), said('trivial', { risk: true })).guard).toBe(false);
  });

  test('a guard is a risk', () => {
    expect(judge(facts(), said('small', { guard: true, risk: false })).risk).toBe(true);
  });

  test('a docs-only change is not runnable, and a removed file removes behaviour', () => {
    expect(
      judge(
        facts([
          ['README.md', 4],
          ['docs/a.txt', 1],
        ]),
        said('small'),
      ).runnable,
    ).toBe(false);
    expect(
      judge(
        facts([
          ['README.md', 4],
          ['src/a.ts', 1],
        ]),
        said('small'),
      ).runnable,
    ).toBe(true);
    expect(judge(facts([['src/old.ts', 0, 30, 'removed']]), said('small')).removes).toBe(true);
  });
});

describe('the models and lanes for each size', () => {
  const table = (over: Partial<Sized>): Record<Size, string> => {
    const out = {} as Record<Size, string>;
    for (const s of SIZES) {
      const p = choose(sized(s, { removes: true, ...over }));
      const ctx = p.context ? pk(p.context) : '-';
      const verify = p.verify ? pk(p.verify) : '-';
      out[s] = `${pk(p.reviewer)} | ${lanesOf(p) || 'one pass'} | ctx ${ctx} | verify ${verify}`;
    }
    return out;
  };

  test('plain: Standard leads at low effort for small diffs, medium above, no Opus anywhere', () => {
    expect(table({})).toEqual({
      trivial: 'standard/lowest | one pass | ctx - | verify -',
      small:
        'standard/lowest | a:standard/lowest c:quick/lowest d:standard/lowest e:standard/lowest | ctx quick/lowest | verify standard/lowest',
      medium:
        'standard/default | a:standard/default b:standard/default c:quick/lowest d:standard/default e:standard/default | ctx quick/lowest | verify standard/default',
      large:
        'standard/default | a:standard/default b:standard/default c:quick/lowest d:standard/default e:standard/default | ctx standard/lowest | verify standard/default',
    });
  });

  test('risky but not guarded: Sonnet at medium, with the advisor, and still no Opus pick', () => {
    expect(table({ risk: true })).toEqual({
      trivial: 'standard/default | one pass | ctx - | verify -',
      small:
        'standard/default | a:standard/default b:standard/default c:quick/lowest d:standard/default e:standard/default | ctx quick/lowest | verify standard/default',
      medium:
        'standard/default | a:standard/default b:standard/default c:quick/lowest d:standard/default e:standard/default | ctx quick/lowest | verify standard/default',
      large:
        'standard/default | a:standard/default b:standard/default c:quick/lowest d:standard/default e:standard/default | ctx standard/lowest | verify standard/default',
    });
  });

  test('guarded: Standard leads and verifies, and exactly one lane (b, traced) runs on Opus; a trivial PR stays one pass', () => {
    expect(table({ risk: true, guard: true, why: 'touches auth' })).toEqual({
      trivial: 'standard/default | one pass | ctx - | verify -',
      small:
        'standard/default | a:standard/default b:deep/default c:quick/lowest d:standard/default e:standard/default | ctx quick/lowest | verify standard/default',
      medium:
        'standard/default | a:standard/default b:deep/default c:quick/lowest d:standard/default e:standard/default | ctx quick/lowest | verify standard/default',
      large:
        'standard/default | a:standard/default b:deep/default c:quick/lowest d:standard/default e:standard/default | ctx standard/lowest | verify standard/default',
    });
  });

  test('when Sonnet asks for the deep tier, it is the same one lane: the lead stays standard', () => {
    const plan = choose(sized('small', { needsDeep: true, why: 'too subtle for a standard lead' }));
    expect(pk(plan.reviewer)).toBe('standard/lowest');
    expect(lanesOf(plan)).toContain('b:deep/default');
    expect(plan.lanes.filter((l) => l.model === 'deep')).toHaveLength(1);
    expect(plan.deepWhy).toBe('too subtle for a standard lead');
  });

  test('docs, tests and config only run at low effort', () => {
    const p = choose(sized('medium', { runnable: false }));
    expect(pk(p.reviewer)).toBe('standard/lowest');
    expect(lanesOf(p)).toBe('a:standard/lowest b:standard/lowest c:quick/lowest');
  });

  test('the advisor is always Opus at medium', () => {
    for (const s of SIZES) expect(pk(choose(sized(s)).advisor)).toBe('deep/default');
  });

  test('guard paths always get one Opus lane with the reason, whoever sized the PR', () => {
    for (const [path, why] of [
      ['src/auth/a.ts', 'touches auth'],
      ['db/migrations/1.sql', 'touches migrations'],
      ['config/secrets.ts', 'touches secrets'],
    ] as const) {
      for (const size of ['small', 'medium', 'large'] as const) {
        const p = choose(judge(facts([[path, 1]]), said(size)), 'quick');
        expect(p.guard).toBe(true);
        expect(p.deepWhy).toBe(why);
        expect(lanesOf(p)).toContain('a:standard/');
        expect(lanesOf(p)).toContain('b:deep/default');
        expect(p.lanes.filter((l) => l.model === 'deep')).toHaveLength(1);
        expect(pk(p.verify ?? p.advisor)).toBe('standard/default');
      }
    }
  });

  test("the model's own reason names the deep lane when no path does", () => {
    const p = choose(judge(facts(), said('medium', { guard: true, why: 'moves money between accounts' })));
    expect(p.deepWhy).toBe('moves money between accounts');
    expect(choose(judge(facts(), said('medium', { guard: true }))).deepWhy).toBe('a risk the sizing flagged');
  });

  test('an ordinary PR gets no deep lane, however large or risky', () => {
    for (const size of SIZES) {
      const p = choose(judge(facts([['src/features/list.ts', 5]]), said(size, { risk: true })));
      expect(p.deepWhy).toBeUndefined();
      expect([p.reviewer, p.verify, ...p.lanes].every((x) => x?.model !== 'deep')).toBe(true);
    }
  });

  test('no pick of any combination goes above medium, and Opus runs at most one lane of a guarded PR', () => {
    for (const size of SIZES) {
      for (const risk of [true, false]) {
        for (const guard of [true, false]) {
          for (const needsDeep of [true, false]) {
            for (const runnable of [true, false]) {
              for (const removes of [true, false]) {
                const p = choose({ complexity: size, risk: risk || guard, guard, runnable, removes, needsDeep });
                const work = [
                  p.reviewer,
                  ...(p.context ? [p.context] : []),
                  ...(p.verify ? [p.verify] : []),
                  ...p.lanes,
                ];
                const picks = [...work, p.advisor];
                expect(picks.every((x) => x.effort !== 'highest')).toBe(true);
                expect(picks.every((x) => x.model !== 'quick' || x.effort === 'lowest')).toBe(true);
                expect(picks.every((x) => x.model !== 'deep' || x.effort === 'default')).toBe(true);
                const deepLanes = p.lanes.filter((l) => l.model === 'deep');
                expect(work.filter((x) => x.model === 'deep')).toEqual(deepLanes);
                if (size !== 'trivial' && (guard || needsDeep)) {
                  expect(deepLanes.map((l) => l.id)).toEqual(['b']);
                  expect(p.deepWhy).toBeTruthy();
                } else {
                  expect(deepLanes).toEqual([]);
                  expect(p.deepWhy).toBeUndefined();
                }
                expect(p.reviewer.model).toBe('standard');
                expect(p.verify?.model ?? 'standard').toBe('standard');
              }
            }
          }
        }
      }
    }
  });

  test('lanes that cannot apply are dropped', () => {
    expect(lanesOf(choose(sized('small', { runnable: false })))).toBe('a:standard/lowest c:quick/lowest');
    expect(lanesOf(choose(sized('medium', { runnable: false })))).toBe(
      'a:standard/lowest b:standard/lowest c:quick/lowest',
    );
    expect(lanesOf(choose(sized('small', { removes: true })))).toBe(
      'a:standard/lowest c:quick/lowest d:standard/lowest e:standard/lowest',
    );
  });

  test('a small PR runs fewer lanes than a large one', () => {
    const lanes = (s: Size) => choose(sized(s, { removes: true })).lanes.length;
    expect(lanes('trivial')).toBe(0);
    expect(lanes('small')).toBeLessThan(lanes('medium'));
  });
});

describe('the ladder', () => {
  const diff = '--- src/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
  const sure =
    '{"complexity": "small", "risk": false, "guard": false, "runnable": true, "removes": false, "sure": true}';
  const unsure = sure.replace('"sure": true', '"sure": false');

  // Fake rungs: what each returns (null: it failed or was too slow), and what each was asked.
  function rungs(haiku: string | null, sonnet: string | null, patch: string | null = diff, opus: string | null = null) {
    const asked: { rung: string; prompt: string }[] = [];
    const ask: Ask = (prompt, rung) => {
      asked.push({ rung, prompt });
      return Promise.resolve({ quick: haiku, standard: sonnet, deep: opus }[rung]);
    };
    let reads = 0;
    const read = () => {
      reads++;
      return Promise.resolve(patch);
    };
    return { ask, read, asked, reads: () => reads };
  }

  test('step 1: when Haiku is sure its pick stands, and Sonnet is never asked nor the diff read', async () => {
    const r = rungs(sure, verdict());
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan.sized).toBe('quick');
    expect(pk(plan.reviewer)).toBe('standard/lowest');
    expect(r.asked.map((a) => a.rung)).toEqual(['quick']);
    expect(r.reads()).toBe(0);
  });

  test('step 2: when Haiku is unsure, Sonnet reads the diff and sizes the PR, and can lead it', async () => {
    const r = rungs(unsure, verdict({ complexity: 'large' }));
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan).toMatchObject({
      sized: 'standard',
      complexity: 'large',
      reviewer: { model: 'standard', effort: 'default' },
    });
    expect(r.asked.map((a) => a.rung)).toEqual(['quick', 'standard']);
    expect(r.asked[1]?.prompt).toContain('+new');
    expect(r.reads()).toBe(1);
  });

  test('step 2 also runs when Haiku said nothing usable or failed', async () => {
    for (const haiku of ['standard', '', null]) {
      const r = rungs(haiku, verdict());
      expect((await ladder(facts(), r.ask, r.read)).sized).toBe('standard');
      expect(r.asked.map((a) => a.rung)).toEqual(['quick', 'standard']);
    }
  });

  test('step 2 puts one lane on Opus, never the lead, when Sonnet says the PR needs the deep tier', async () => {
    const r = rungs(unsure, verdict({ lead: 'deep', risk: true, why: 'subtle lock ordering' }));
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan).toMatchObject({ sized: 'standard', reviewer: { model: 'standard', effort: 'default' } });
    expect(plan.deepWhy).toBe('subtle lock ordering');
    expect(lanesOf(plan)).toContain('a:standard/default b:deep/default');
  });

  test("Sonnet's guard call puts Opus on the traced lane only, still led by Sonnet", async () => {
    const r = rungs(unsure, verdict({ risk: true, guard: true, why: 'touches payments' }));
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan).toMatchObject({ sized: 'standard', guard: true, reviewer: { model: 'standard', effort: 'default' } });
    expect(lanesOf(plan)).toContain('a:standard/default b:deep/default');
    expect(plan.deepWhy).toBe('touches payments');
    expect(pk(plan.verify ?? plan.advisor)).toBe('standard/default');
  });

  test("Haiku's guard call counts when it is sure, and so do the path rules", async () => {
    const r = rungs(sure.replace('"guard": false', '"guard": true, "why": "concurrency in the queue"'), null);
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan).toMatchObject({ sized: 'quick', guard: true, deepWhy: 'concurrency in the queue' });
    expect(lanesOf(plan)).toContain('b:deep/default');
    const paths = rungs(sure, null);
    const byPath = await ladder(facts([['src/auth/a.ts', 3]]), paths.ask, paths.read);
    expect(byPath).toMatchObject({ guard: true, deepWhy: 'touches auth' });
  });

  test('an ordinary PR is planned with no deep lane', async () => {
    const r = rungs(sure, null);
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan.guard).toBe(false);
    expect(plan.deepWhy).toBeUndefined();
    expect([plan.reviewer, plan.verify, ...plan.lanes].every((x) => x?.model !== 'deep')).toBe(true);
  });

  test('a diff over the cap, or one that cannot be read, is sized by Sonnet from the facts', async () => {
    const r = rungs(unsure, verdict({ complexity: 'large' }), null);
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan).toMatchObject({ sized: 'standard', complexity: 'large' });
    expect(r.asked.map((a) => a.rung)).toEqual(['quick', 'standard']);
    expect(r.asked[1]?.prompt).toContain('too big to include');
  });

  test('step 3: when Sonnet fails, is too slow or garbles its answer, every lane runs on Sonnet and Opus is never asked', async () => {
    for (const sonnet of [null, 'maybe', verdict({ lead: 'nobody' })]) {
      for (const path of ['docs/a.md', 'src/auth/a.ts']) {
        const r = rungs(unsure, sonnet, diff, verdict({ complexity: 'large' }));
        const plan = await ladder(facts([[path, 3]]), r.ask, r.read);
        expect(r.asked.map((a) => a.rung)).toEqual(['quick', 'standard']);
        expect(plan).toMatchObject({ sized: 'none', guard: false, reviewer: { model: 'standard', effort: 'default' } });
        expect(plan.lanes.map((l) => l.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
        expect(plan.deepWhy).toBeUndefined();
        expect([plan.reviewer, plan.verify, ...plan.lanes].every((x) => x?.model !== 'deep')).toBe(true);
        expect(pk(plan.verify ?? plan.advisor)).toBe('standard/default');
      }
    }
  });

  test('a ladder always ends in a plan, and never in a rung above medium', async () => {
    for (const answers of [
      [sure, null, null],
      [null, null, null],
      [unsure, verdict(), null],
      [unsure, null, verdict()],
      ['x', 'y', 'z'],
    ] as const) {
      const r = rungs(answers[0], answers[1], diff, answers[2]);
      const plan = await ladder(facts(), r.ask, r.read);
      const picks = [plan.reviewer, plan.advisor, ...plan.lanes, ...(plan.context ? [plan.context] : [])];
      expect(picks.every((x) => x.effort !== 'highest')).toBe(true);
      expect(plan.lanes.length > 0 || plan.complexity === 'trivial').toBe(true);
    }
  });

  test('the files still raise what Sonnet said', async () => {
    const r = rungs(unsure, verdict({ complexity: 'trivial' }));
    const plan = await ladder(facts([['src/a.ts', 500]]), r.ask, r.read);
    expect(plan.complexity).toBe('medium');
  });
});

describe('what it says about a plan', () => {
  const small = choose(sized('small'));

  test('the ladder line says who sized it, who leads and how often Deep advised', () => {
    expect(ladderLine(small)).toBe('Quick sized it · Standard lead');
    expect(ladderLine({ ...small, sized: 'standard', advised: 2 })).toBe(
      'Standard sized it · Standard lead · Deep advised 2×',
    );
    expect(ladderLine({ ...small, sized: 'standard', advised: 0 })).toBe('Standard sized it · Standard lead');
    expect(ladderLine({ ...small, sized: 'deep', reviewer: { model: 'deep', effort: 'default' } })).toBe(
      'Deep sized it · Deep lead',
    );
    expect(ladderLine({ ...small, sized: 'none', reviewer: { model: 'deep', effort: 'default' } })).toBe(
      'Sizing failed · Deep lead',
    );
  });

  test('the models line names each model with its effort', () => {
    expect(detailLine(small)).toBe(
      'lead lowest · Quick/lowest context · lanes Standard/lowest a d, Quick/lowest c · Standard/lowest verify',
    );
    expect(detailLine(choose(sized('trivial')))).toBe('lead lowest · one pass');
    expect(detailLine(choose(sized('medium', { risk: true, guard: true, why: 'touches auth' })))).toBe(
      'lead default · Quick/lowest context · lanes Standard/default a d, Deep/default b (deep: touches auth), Quick/lowest c · Standard/default verify',
    );
    expect(ladderLine(everything())).toBe('Sizing failed · Standard lead');
    expect(modelsLine({ ...small, sized: 'standard', advised: 2 })).toBe(
      'Standard sized it · Standard lead · Deep advised 2× · lead lowest · Quick/lowest context · lanes Standard/lowest a d, Quick/lowest c · Standard/lowest verify',
    );
  });

  test('the review body ends with the one models line', () => {
    expect(closing([], '', 'pass', '', modelsLine(choose(sized('trivial'))))).toBe(
      '**Models:** Quick sized it · Standard lead · lead lowest · one pass',
    );
    expect(closing([], '', 'pass', '')).toBe('');
  });
});

describe('the brief', () => {
  const opts = { owner: 'Owner', box: '/box', workdir: '', project: 'p', rereview: '', models: MODELS };
  const flat = (text: string): string => text.replace(/\s+/g, ' ');

  test('names the models and lanes to run, and passes each child its model and effort', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('medium')) });
    expect(text).toContain('This chat runs on the standard tier (m-sonnet)');
    expect(text).toContain('- the context child: target.model "m-haiku", target.options {"effort": "low"}');
    expect(text).toContain('- lane a: target.model "m-sonnet", target.options {"effort": "medium"}');
    expect(text).toContain('- lane c: target.model "m-haiku", target.options {"effort": "low"}');
    expect(text).toContain('- lane d: target.model "m-sonnet", target.options {"effort": "medium"}');
    expect(text).toContain('- the verify children: target.model "m-sonnet", target.options {"effort": "medium"}');
    expect(text).toContain('Run only lanes a, b, c, d');
    expect(text).toContain('\nd. QA, only when the PR changes behaviour that can be run');
    expect(text).not.toContain('\ne. What the PR takes away.');
    expect(text).toContain('Add "advised"');
  });

  test('says who sized the PR', () => {
    expect(lead(facts(), { ...opts, plan: choose(sized('medium'), 'quick') })).toContain(
      "a quick triage read the PR's facts and sized it medium",
    );
    expect(lead(facts(), { ...opts, plan: choose(sized('medium'), 'standard') })).toContain(
      'the standard tier (m-sonnet) read its diff and sized it medium',
    );
  });

  test('a small PR runs fewer lanes', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('small')) });
    expect(text).toContain('Run only lanes a, c, d');
    expect(text).not.toContain('- lane b:');
    expect(text).not.toContain('\nb. Correctness, traced.');
  });

  test('names the deep-tier advisor with the exact model and options for delegate_task, and how to ask it', () => {
    for (const s of SIZES) {
      const text = flat(lead(facts(), { ...opts, plan: choose(sized(s)) }));
      if (s !== 'trivial') {
        expect(text).toContain(
          '- the advisor (step 5), one narrow question per child: target.model "m-opus", target.options {"effort": "medium"}',
        );
      }
      expect(text).toContain('Advise, never hand over.');
      expect(text).toContain(
        'start one fresh child thread with delegate_task on target.model "m-opus", target.options {"effort": "medium"}',
      );
      expect(text).toContain(
        'Ask one narrow question: that one candidate or call, with only the hunks and file:line it turns on',
      );
      expect(text).toContain('never the diff, the review so far or another candidate');
      expect(text).toContain('Do not redo the review or a lane on a bigger model.');
      expect(text).toContain('a possible security issue, a subtle race or ordering bug, a big blast radius');
      expect(text).toContain('write the number as "advised"');
      expect(text).not.toContain('Escalate, never redo');
    }
  });

  test('a plain PR has no deep lane, verify or lead: the deep tier only advises', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('large', { risk: true })) });
    expect(text).toContain('This chat runs on the standard tier (m-sonnet)');
    expect(text).not.toContain('- lane a: target.model "m-opus"');
    expect(text).not.toContain('- lane b: target.model "m-opus"');
    expect(text).not.toContain('- the verify children: target.model "m-opus"');
    expect(text).not.toContain('run directly');
  });

  test('a guarded PR puts one lane on the deep tier with the reason, led and verified by standard', () => {
    const text = lead(facts(), {
      ...opts,
      plan: choose(sized('medium', { risk: true, guard: true, why: 'touches auth' })),
    });
    expect(text).toContain('This chat runs on the standard tier (m-sonnet)');
    expect(flat(text)).toContain(
      'Lane b, the traced correctness lane, runs on the deep tier (m-opus) (deep: touches auth); it is the only lane on that tier.',
    );
    expect(text).toContain('- lane a: target.model "m-sonnet", target.options {"effort": "medium"}');
    expect(text).toContain('- lane b: target.model "m-opus", target.options {"effort": "medium"}');
    expect(text).toContain('- the verify children: target.model "m-sonnet", target.options {"effort": "medium"}');
    expect(flat(text)).toContain(
      'The exception: a candidate that lane b (on the deep tier) reports as severe (a security hole, lost money or data, a large blast radius) is verified by a child on target.model "m-opus"',
    );
  });

  test('a PR the standard tier asks the deep tier for gets the same one lane, never a deep lead', () => {
    const text = lead(facts(), {
      ...opts,
      plan: choose(sized('medium', { risk: true, needsDeep: true, why: 'subtle lock ordering' }), 'standard'),
    });
    expect(text).toContain('This chat runs on the standard tier (m-sonnet)');
    expect(flat(text)).toContain('(deep: subtle lock ordering)');
    expect(text).toContain('- lane a: target.model "m-sonnet"');
    expect(text).toContain('- lane b: target.model "m-opus"');
  });

  test('an ordinary PR names no deep lane and no severe-candidate exception', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('large', { risk: true })) });
    expect(text).not.toContain('(deep:');
    expect(text).not.toContain('The exception: a candidate that lane');
  });

  test('a lane that is not run leaves its QA out of the hand-over', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('small', { runnable: false })) });
    expect(text).toContain('No QA lane runs on this PR: leave "qa" out of review.json');
    expect(text).not.toContain('The QA child thread reports');
  });

  test('a trivial PR is reviewed in one pass, with no children but the advisor', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('trivial')) });
    expect(text).toContain('Do the work yourself in this chat');
    expect(text).toContain('review yourself in this chat, in one pass, without child threads');
    expect(text).toContain('## 4. Find: yourself, in this chat');
    expect(text).not.toContain('run these as T3 child threads, in parallel');
    expect(text).not.toContain('context.md, at most 60 lines');
    expect(text).not.toContain('- lane a:');
    expect(text).toContain('target.model "m-opus"');
  });

  test('high effort is only the narrow second step of an advisor consult, for a confirmed serious finding', () => {
    for (const s of SIZES) {
      for (const guard of [true, false]) {
        const text = flat(lead(facts(), { ...opts, plan: choose(sized(s, { risk: guard, guard })) }));
        expect(text.match(/"effort": "high"/g)).toHaveLength(1);
        expect(text).toContain(
          'Only when the advisor confirms a serious finding (a security hole, data loss, a large blast radius) and still cannot settle it, ask that one question again on target.model "m-opus", target.options {"effort": "high"}',
        );
        expect(text).not.toContain('"effort": "xhigh"');
      }
    }
  });

  test('says who sized it when the deep tier did, or when nobody could', () => {
    expect(lead(facts(), { ...opts, plan: choose(sized('medium'), 'deep') })).toContain(
      'the deep tier (m-opus) read its diff and sized it medium',
    );
    const none = lead(facts(), { ...opts, plan: everything() });
    expect(none).toContain(
      'This chat runs on the standard tier (m-sonnet): no model could size it, so every lane runs on the standard tier',
    );
    expect(none).toContain('Run only lanes a, b, c, d, e');
    expect(none).toContain('- lane a: target.model "m-sonnet", target.options {"effort": "medium"}');
    expect(none).toContain('- lane b: target.model "m-sonnet", target.options {"effort": "medium"}');
    expect(none).not.toContain('(deep:');
  });

  test('an agent that is not on Claude (no plan) gets the plain brief: every lane, no model settings', () => {
    const text = lead(facts(), { ...opts, plan: null });
    for (const id of [
      'a. Correctness, diff first',
      'b. Correctness, traced',
      'c. Repository rules',
      'd. QA, only',
      'e. What the PR takes away',
    ]) {
      expect(text).toContain(`\n${id}`);
    }
    expect(text).toContain('Do the work through T3 child threads');
    expect(text).not.toContain('target.model');
    expect(text).not.toContain('Advise, never hand over');
    expect(text).not.toContain('"advised"');
  });
});

describe('plans stored before tiers', () => {
  const stored = {
    complexity: 'small',
    risk: false,
    guard: false,
    sized: 'sonnet',
    reviewer: { model: 'claude-sonnet-5-5', effort: 'medium' },
    lanes: [{ id: 'a', model: 'haiku', effort: 'low' }],
    context: null,
    verify: { model: 'opus', effort: 'high' },
    advisor: { model: 'opus', effort: 'medium' },
  };

  test('a plan that names Claude’s models and absolute efforts reads as its tiers', () => {
    const plan = Plan.parse(stored);
    expect(plan.sized).toBe('standard');
    expect(plan.reviewer).toEqual({ model: 'standard', effort: 'default' });
    expect(plan.lanes[0]).toEqual({ id: 'a', model: 'quick', effort: 'lowest' });
    expect(plan.verify).toEqual({ model: 'deep', effort: 'highest' });
  });

  test('a tier the owner fixed for reviews runs every lane on it', () => {
    const plan = fixed('standard');
    expect(plan.sized).toBe('fixed');
    expect([plan.reviewer, plan.advisor, plan.verify, ...plan.lanes].every((p) => p?.model === 'standard')).toBe(true);
    expect(plan.lanes.map((l) => l.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(plan.deepWhy).toBeUndefined();
    expect(ladderLine(plan)).toBe('Fixed tier · Standard lead');
  });

  test('forcing the deep tier runs everything on it and says so', () => {
    const plan = fixed('deep');
    expect([plan.reviewer, plan.advisor, plan.verify, ...plan.lanes].every((p) => p?.model === 'deep')).toBe(true);
    expect(plan.deepWhy).toBe('the owner fixed the deep tier for reviews');
    expect(ladderLine(plan)).toBe('Fixed tier · Deep lead');
    expect(detailLine(plan)).toContain('(deep: the owner fixed the deep tier for reviews)');
    expect(fixed('quick').lanes.every((l) => l.model === 'quick')).toBe(true);
  });

  test('a plan stored before the deep reason still reads', () => {
    expect(Plan.parse(stored).deepWhy).toBeUndefined();
    expect(Plan.parse({ ...stored, deepWhy: 'touches auth' }).deepWhy).toBe('touches auth');
  });
});
