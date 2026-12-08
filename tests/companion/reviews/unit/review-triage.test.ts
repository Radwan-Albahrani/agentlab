import { describe, expect, test } from 'bun:test';
import { lead } from '#companion/src/reviewer/prompt.ts';
import type { Facts } from '#companion/src/reviewer/pulls.ts';
import { closing } from '#companion/src/reviewer/report.ts';
import {
  SIZES,
  choose,
  detailLine,
  everything,
  judge,
  ladder,
  ladderLine,
  modelsLine,
  parse,
  parseVerdict,
  prompt,
  sizePrompt,
  type Ask,
  type Judgement,
  type Pick,
  type Plan,
  type Sized,
  type Size,
} from '@agentlab/platform/review/triage';

const MODELS = { haiku: 'm-haiku', sonnet: 'm-sonnet', opus: 'm-opus' };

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
  needsOpus: false,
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
    lead: 'sonnet',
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
      lead: 'sonnet',
    });
    expect(parseVerdict(verdict({ lead: 'opus' }))?.lead).toBe('opus');
    expect(parseVerdict(verdict({ lead: 'haiku' }))).toBeNull();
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
    expect(p).toContain('"lead": "sonnet" | "opus"');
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

  test('plain: Sonnet leads at low effort for small diffs, medium above, no Opus anywhere', () => {
    expect(table({})).toEqual({
      trivial: 'sonnet/low | one pass | ctx - | verify -',
      small: 'sonnet/low | a:sonnet/low c:haiku/low d:sonnet/low e:sonnet/low | ctx haiku/low | verify sonnet/low',
      medium:
        'sonnet/medium | a:sonnet/medium b:sonnet/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx haiku/low | verify sonnet/medium',
      large:
        'sonnet/medium | a:sonnet/medium b:sonnet/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx sonnet/low | verify sonnet/medium',
    });
  });

  test('risky but not guarded: Sonnet at medium, with the advisor, and still no Opus pick', () => {
    expect(table({ risk: true })).toEqual({
      trivial: 'sonnet/medium | one pass | ctx - | verify -',
      small:
        'sonnet/medium | a:sonnet/medium b:sonnet/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx haiku/low | verify sonnet/medium',
      medium:
        'sonnet/medium | a:sonnet/medium b:sonnet/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx haiku/low | verify sonnet/medium',
      large:
        'sonnet/medium | a:sonnet/medium b:sonnet/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx sonnet/low | verify sonnet/medium',
    });
  });

  test('guarded: Sonnet leads, Opus medium runs the correctness lanes and verify at any size', () => {
    expect(table({ risk: true, guard: true })).toEqual({
      trivial: 'opus/medium | one pass | ctx - | verify -',
      small:
        'sonnet/medium | a:opus/medium b:opus/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx haiku/low | verify opus/medium',
      medium:
        'sonnet/medium | a:opus/medium b:opus/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx haiku/low | verify opus/medium',
      large:
        'sonnet/medium | a:opus/medium b:opus/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx sonnet/low | verify opus/medium',
    });
  });

  test('when Sonnet cannot lead it: Opus medium leads, with the correctness lanes and verify', () => {
    expect(table({ risk: true, needsOpus: true })).toEqual({
      trivial: 'opus/medium | one pass | ctx - | verify -',
      small:
        'opus/medium | a:opus/medium b:opus/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx haiku/low | verify opus/medium',
      medium:
        'opus/medium | a:opus/medium b:opus/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx haiku/low | verify opus/medium',
      large:
        'opus/medium | a:opus/medium b:opus/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx sonnet/low | verify opus/medium',
    });
  });

  test('docs, tests and config only run at low effort', () => {
    const p = choose(sized('medium', { runnable: false }));
    expect(pk(p.reviewer)).toBe('sonnet/low');
    expect(lanesOf(p)).toBe('a:sonnet/low b:sonnet/low c:haiku/low');
  });

  test('the advisor is always Opus at medium', () => {
    for (const s of SIZES) expect(pk(choose(sized(s)).advisor)).toBe('opus/medium');
  });

  test('guard paths always get Opus correctness lanes, whoever sized the PR', () => {
    for (const path of ['src/auth/a.ts', 'db/migrations/1.sql', 'config/secrets.ts']) {
      for (const size of ['small', 'medium', 'large'] as const) {
        const p = choose(judge(facts([[path, 1]]), said(size)), 'haiku');
        expect(p.guard).toBe(true);
        expect(lanesOf(p)).toContain('a:opus/medium');
        expect(lanesOf(p)).toContain('b:opus/medium');
        expect(pk(p.verify ?? p.advisor)).toBe('opus/medium');
      }
    }
  });

  test('no pick of any combination goes above medium, and Opus runs only a guarded or Opus-led PR', () => {
    for (const size of SIZES) {
      for (const risk of [true, false]) {
        for (const guard of [true, false]) {
          for (const needsOpus of [true, false]) {
            for (const runnable of [true, false]) {
              for (const removes of [true, false]) {
                const p = choose({ complexity: size, risk: risk || guard, guard, runnable, removes, needsOpus });
                const work = [
                  p.reviewer,
                  ...(p.context ? [p.context] : []),
                  ...(p.verify ? [p.verify] : []),
                  ...p.lanes,
                ];
                const picks = [...work, p.advisor];
                expect(picks.every((x) => x.effort !== 'high')).toBe(true);
                expect(picks.every((x) => x.model !== 'haiku' || x.effort === 'low')).toBe(true);
                expect(picks.every((x) => x.model !== 'opus' || x.effort === 'medium')).toBe(true);
                if (!guard && !needsOpus) expect(work.every((x) => x.model !== 'opus')).toBe(true);
                if (size !== 'trivial' && (guard || needsOpus)) {
                  const correctness = p.lanes.filter((l) => 'ab'.includes(l.id));
                  expect([...correctness, p.verify].every((x) => x?.model === 'opus')).toBe(true);
                }
                if (needsOpus || (guard && size === 'trivial')) expect(p.reviewer.model).toBe('opus');
                else expect(p.reviewer.model).toBe('sonnet');
              }
            }
          }
        }
      }
    }
  });

  test('lanes that cannot apply are dropped', () => {
    expect(lanesOf(choose(sized('small', { runnable: false })))).toBe('a:sonnet/low c:haiku/low');
    expect(lanesOf(choose(sized('medium', { runnable: false })))).toBe('a:sonnet/low b:sonnet/low c:haiku/low');
    expect(lanesOf(choose(sized('small', { removes: true })))).toBe(
      'a:sonnet/low c:haiku/low d:sonnet/low e:sonnet/low',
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
      return Promise.resolve({ haiku, sonnet, opus }[rung]);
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
    expect(plan.sized).toBe('haiku');
    expect(pk(plan.reviewer)).toBe('sonnet/low');
    expect(r.asked.map((a) => a.rung)).toEqual(['haiku']);
    expect(r.reads()).toBe(0);
  });

  test('step 2: when Haiku is unsure, Sonnet reads the diff and sizes the PR, and can lead it', async () => {
    const r = rungs(unsure, verdict({ complexity: 'large' }));
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan).toMatchObject({
      sized: 'sonnet',
      complexity: 'large',
      reviewer: { model: 'sonnet', effort: 'medium' },
    });
    expect(r.asked.map((a) => a.rung)).toEqual(['haiku', 'sonnet']);
    expect(r.asked[1]?.prompt).toContain('+new');
    expect(r.reads()).toBe(1);
  });

  test('step 2 also runs when Haiku said nothing usable or failed', async () => {
    for (const haiku of ['standard', '', null]) {
      const r = rungs(haiku, verdict());
      expect((await ladder(facts(), r.ask, r.read)).sized).toBe('sonnet');
      expect(r.asked.map((a) => a.rung)).toEqual(['haiku', 'sonnet']);
    }
  });

  test('step 2 sends the PR to Opus only when Sonnet says it cannot lead it', async () => {
    const r = rungs(unsure, verdict({ lead: 'opus', risk: true }));
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan).toMatchObject({ sized: 'sonnet', reviewer: { model: 'opus', effort: 'medium' } });
    expect(lanesOf(plan)).toContain('a:opus/medium b:opus/medium');
  });

  test("Sonnet's guard call puts Opus on the correctness lanes, still led by Sonnet", async () => {
    const r = rungs(unsure, verdict({ risk: true, guard: true }));
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan).toMatchObject({ sized: 'sonnet', guard: true, reviewer: { model: 'sonnet', effort: 'medium' } });
    expect(lanesOf(plan)).toContain('a:opus/medium b:opus/medium');
  });

  test("Haiku's guard call counts when it is sure, and so do the path rules", async () => {
    const r = rungs(sure.replace('"guard": false', '"guard": true'), null);
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan).toMatchObject({ sized: 'haiku', guard: true });
    expect(lanesOf(plan)).toContain('a:opus/medium');
    const paths = rungs(sure, null);
    expect((await ladder(facts([['src/auth/a.ts', 3]]), paths.ask, paths.read)).guard).toBe(true);
  });

  test('step 3: when Sonnet fails, is too slow or garbles its answer, Opus at medium sizes it from the diff', async () => {
    for (const sonnet of [null, 'maybe', verdict({ lead: 'nobody' })]) {
      const r = rungs(unsure, sonnet, diff, verdict({ complexity: 'large' }));
      const plan = await ladder(facts(), r.ask, r.read);
      expect(plan).toMatchObject({
        sized: 'opus',
        complexity: 'large',
        reviewer: { model: 'sonnet', effort: 'medium' },
      });
      expect(r.asked.map((a) => a.rung)).toEqual(['haiku', 'sonnet', 'opus']);
      expect(r.asked[2]?.prompt).toContain('+new');
    }
  });

  test('Opus may also say it must lead, and then runs the correctness lanes and verify', async () => {
    const r = rungs(null, null, diff, verdict({ lead: 'opus', risk: true }));
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan).toMatchObject({ sized: 'opus', reviewer: { model: 'opus', effort: 'medium' } });
    expect(lanesOf(plan)).toContain('a:opus/medium b:opus/medium');
  });

  test('a diff over the cap, or one that cannot be read, skips Sonnet: Opus sizes it from the facts', async () => {
    const r = rungs(unsure, verdict(), null, verdict({ complexity: 'large' }));
    const plan = await ladder(facts(), r.ask, r.read);
    expect(plan.sized).toBe('opus');
    expect(r.asked.map((a) => a.rung)).toEqual(['haiku', 'opus']);
    expect(r.asked[1]?.prompt).toContain('too big to include');
  });

  test('step 4: when Opus cannot size it either, Opus at medium leads it with the full lane set', async () => {
    for (const opus of [null, 'unreadable', unsure]) {
      const r = rungs(null, null, diff, opus);
      const plan = await ladder(facts([['docs/a.md', 3]]), r.ask, r.read);
      expect(r.asked.map((a) => a.rung)).toEqual(['haiku', 'sonnet', 'opus']);
      expect(plan).toMatchObject({ sized: 'none', reviewer: { model: 'opus', effort: 'medium' } });
      expect(plan.lanes.map((l) => l.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
      expect(lanesOf(plan)).toContain('a:opus/medium b:opus/medium');
      expect(pk(plan.verify ?? plan.advisor)).toBe('opus/medium');
    }
    const nodiff = rungs(null, verdict(), null);
    expect((await ladder(facts(), nodiff.ask, nodiff.read)).sized).toBe('none');
    expect(nodiff.asked.map((a) => a.rung)).toEqual(['haiku', 'opus']);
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
      expect(picks.every((x) => x.effort !== 'high')).toBe(true);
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

  test('the ladder line says who sized it, who leads and how often Opus advised', () => {
    expect(ladderLine(small)).toBe('Haiku sized it · Sonnet lead');
    expect(ladderLine({ ...small, sized: 'sonnet', advised: 2 })).toBe(
      'Sonnet sized it · Sonnet lead · Opus advised 2×',
    );
    expect(ladderLine({ ...small, sized: 'sonnet', advised: 0 })).toBe('Sonnet sized it · Sonnet lead');
    expect(ladderLine({ ...small, sized: 'opus', reviewer: { model: 'opus', effort: 'medium' } })).toBe(
      'Opus sized it · Opus lead',
    );
    expect(ladderLine({ ...small, sized: 'none', reviewer: { model: 'opus', effort: 'medium' } })).toBe(
      'Sizing failed · Opus lead',
    );
  });

  test('the models line names each model with its effort', () => {
    expect(detailLine(small)).toBe(
      'lead low · Haiku/low context · lanes Sonnet/low a d, Haiku/low c · Sonnet/low verify',
    );
    expect(detailLine(choose(sized('trivial')))).toBe('lead low · one pass');
    expect(modelsLine({ ...small, sized: 'sonnet', advised: 2 })).toBe(
      'Sonnet sized it · Sonnet lead · Opus advised 2× · lead low · Haiku/low context · lanes Sonnet/low a d, Haiku/low c · Sonnet/low verify',
    );
  });

  test('the review body ends with the one models line', () => {
    expect(closing([], '', 'pass', '', modelsLine(choose(sized('trivial'))))).toBe(
      '**Models:** Haiku sized it · Sonnet lead · lead low · one pass',
    );
    expect(closing([], '', 'pass', '')).toBe('');
  });
});

describe('the brief', () => {
  const opts = { owner: 'Owner', box: '/box', workdir: '', project: 'p', rereview: '', models: MODELS };
  const flat = (text: string): string => text.replace(/\s+/g, ' ');

  test('names the models and lanes to run, and passes each child its model and effort', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('medium')) });
    expect(text).toContain('This chat runs on Sonnet');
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
    expect(lead(facts(), { ...opts, plan: choose(sized('medium'), 'haiku') })).toContain(
      "a quick triage read the PR's facts and sized it medium",
    );
    expect(lead(facts(), { ...opts, plan: choose(sized('medium'), 'sonnet') })).toContain(
      'Sonnet read its diff and sized it medium',
    );
  });

  test('a small PR runs fewer lanes', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('small')) });
    expect(text).toContain('Run only lanes a, c, d');
    expect(text).not.toContain('- lane b:');
    expect(text).not.toContain('\nb. Correctness, traced.');
  });

  test('names the Opus advisor with the exact model and options for delegate_task, and how to ask it', () => {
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

  test('a plain PR has no Opus lane, verify or lead: Opus only advises', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('large', { risk: true })) });
    expect(text).toContain('This chat runs on Sonnet');
    expect(text).not.toContain('- lane a: target.model "m-opus"');
    expect(text).not.toContain('- lane b: target.model "m-opus"');
    expect(text).not.toContain('- the verify children: target.model "m-opus"');
    expect(text).not.toContain('run directly');
  });

  test('a guarded PR puts its correctness lanes and verify on Opus at medium effort, led by Sonnet', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('medium', { risk: true, guard: true })) });
    expect(text).toContain('This chat runs on Sonnet');
    expect(flat(text)).toContain(
      'its correctness lanes and verify run on Opus directly, since an advisor only sees what the lead noticed',
    );
    expect(text).toContain('- lane a: target.model "m-opus", target.options {"effort": "medium"}');
    expect(text).toContain('- lane b: target.model "m-opus", target.options {"effort": "medium"}');
    expect(text).toContain('- the verify children: target.model "m-opus", target.options {"effort": "medium"}');
  });

  test('a PR Sonnet cannot lead runs on Opus', () => {
    const text = lead(facts(), { ...opts, plan: choose(sized('medium', { risk: true, needsOpus: true }), 'sonnet') });
    expect(text).toContain('This chat runs on Opus');
    expect(text).toContain('- lane a: target.model "m-opus"');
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

  test('says who sized it when Opus did, or when nobody could', () => {
    expect(lead(facts(), { ...opts, plan: choose(sized('medium'), 'opus') })).toContain(
      'Opus read its diff and sized it medium',
    );
    const none = lead(facts(), { ...opts, plan: everything(facts()) });
    expect(none).toContain('This chat runs on Opus: no model could size it, so every lane runs');
    expect(none).toContain('Run only lanes a, b, c, d, e');
    expect(none).toContain('- lane a: target.model "m-opus", target.options {"effort": "medium"}');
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
