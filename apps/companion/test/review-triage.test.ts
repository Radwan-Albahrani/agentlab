import { describe, expect, test } from 'bun:test';
import { lead } from '../src/reviewer/prompt.ts';
import type { Facts } from '../src/reviewer/pulls.ts';
import { closing } from '../src/reviewer/report.ts';
import {
  SIZES,
  choose,
  judge,
  modelsLine,
  parse,
  planFrom,
  prompt,
  type Judgement,
  type Pick,
  type Plan,
  type Size,
} from '../src/reviewer/triage.ts';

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
  runnable: true,
  removes: false,
  sure: true,
  ...over,
});

const pk = (p: Pick): string => `${p.model}/${p.effort}`;
const lanesOf = (p: Plan): string => p.lanes.map((l) => `${l.id}:${pk(l)}`).join(' ');
const answer = '{"complexity": "small", "risk": true, "runnable": false, "removes": false, "sure": true}';

describe('reading the quick model', () => {
  test('one JSON object, bare or fenced', () => {
    expect(parse(answer)).toEqual({ complexity: 'small', risk: true, runnable: false, removes: false, sure: true });
    expect(parse(`Here you go:\n\`\`\`json\n${answer}\n\`\`\``)).toEqual(parse(answer));
  });

  test.each([
    ['', 'nothing'],
    ['standard', 'a word'],
    ['{not json}', 'broken JSON'],
    ['{"complexity": "huge", "risk": false, "runnable": true, "removes": false, "sure": true}', 'an unknown size'],
    [
      '{"complexity": "small", "risk": "maybe", "runnable": true, "removes": false, "sure": true}',
      'a risk that is no boolean',
    ],
    ['{"complexity": "small", "risk": false, "runnable": true, "removes": false}', 'no "sure"'],
    ['{"complexity": "small", "risk": false}', 'missing fields'],
    [
      '{"complexity": "small", "risk": false, "runnable": true, "removes": false, "sure": true, "x": 1}',
      'an unknown key',
    ],
  ])('%j is no plan (%s): the review runs as it always did', (text) => {
    expect(parse(text)).toBeNull();
    expect(planFrom(facts(), text)).toBeNull();
  });

  test('the prompt carries the PR facts and no code', () => {
    const p = prompt(facts([['src/auth/login.ts', 10, 2]]));
    expect(p).toContain('Fix the thing');
    expect(p).toContain('modified src/auth/login.ts (+10 -2)');
    expect(p).toContain('Paths that look like auth, security, migrations, payments, infra or CI: src/auth/login.ts');
    expect(p).toContain('"complexity"');
    expect(p).toContain('"sure"');
  });
});

describe("what the files add to the quick model's answer", () => {
  test('it may size a PR up from its files, never down', () => {
    expect(judge(facts([['a.ts', 5]]), said('large')).complexity).toBe('large');
    expect(judge(facts([['a.ts', 500]]), said('trivial')).complexity).toBe('medium');
    expect(judge(facts([['a.ts', 2000]]), said('small')).complexity).toBe('large');
    expect(judge(facts([['a.ts', 60]]), said('trivial')).complexity).toBe('small');
    const many = Array.from({ length: 31 }, (_, i): [string, number] => [`f${i}.ts`, 1]);
    expect(judge(facts(many), said('trivial')).complexity).toBe('large');
  });

  test('sensitive paths make it risky whatever it said', () => {
    for (const path of [
      'src/auth/token.ts',
      'db/migrations/001.sql',
      'billing/invoice.ts',
      '.github/workflows/ci.yml',
      'infra/main.tf',
      'Dockerfile',
    ]) {
      expect(judge(facts([[path, 1]]), said('trivial')).risk).toBe(true);
    }
    expect(judge(facts([['src/authors.ts', 1]]), said('trivial')).risk).toBe(false);
    expect(judge(facts([['src/a.ts', 1]]), said('trivial', { risk: true })).risk).toBe(true);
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

  test('when it is unsure, the stronger choice is Opus at the same effort, never more effort', () => {
    const f = facts([['src/a.ts', 3]]);
    const sure = choose(judge(f, said('small')));
    const unsure = choose(judge(f, said('small', { sure: false })));
    expect(pk(sure.reviewer)).toBe('sonnet/low');
    expect(pk(unsure.reviewer)).toBe('opus/medium');
    expect(unsure.lanes.map((l) => l.effort).every((e) => e !== 'high')).toBe(true);
  });
});

describe('the models and lanes for each size', () => {
  const table = (risk: boolean): Record<Size, string> => {
    const out = {} as Record<Size, string>;
    for (const s of SIZES) {
      const p = choose(said(s, { risk, runnable: true, removes: true }));
      const ctx = p.context ? pk(p.context) : '-';
      const verify = p.verify ? pk(p.verify) : '-';
      out[s] = `${pk(p.reviewer)} | ${lanesOf(p) || 'one pass'} | ctx ${ctx} | verify ${verify}`;
    }
    return out;
  };

  test('without risk: Sonnet at low effort for small diffs, medium above, Opus only for large', () => {
    expect(table(false)).toEqual({
      trivial: 'sonnet/low | one pass | ctx - | verify -',
      small: 'sonnet/low | a:sonnet/low c:haiku/low d:sonnet/low e:sonnet/low | ctx haiku/low | verify sonnet/low',
      medium:
        'sonnet/medium | a:sonnet/medium b:sonnet/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx haiku/low | verify sonnet/medium',
      large:
        'opus/medium | a:sonnet/medium b:opus/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx sonnet/low | verify sonnet/medium',
    });
  });

  test('with risk: Opus at medium leads, and its correctness lanes and verify run on Opus at any size', () => {
    expect(table(true)).toEqual({
      trivial: 'opus/medium | one pass | ctx - | verify -',
      small:
        'opus/medium | a:opus/medium b:opus/medium c:haiku/low d:sonnet/low e:sonnet/low | ctx haiku/low | verify opus/medium',
      medium:
        'opus/medium | a:opus/medium b:opus/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx haiku/low | verify opus/medium',
      large:
        'opus/medium | a:opus/medium b:opus/medium c:haiku/low d:sonnet/medium e:sonnet/medium | ctx sonnet/low | verify opus/medium',
    });
  });

  test('docs, tests and config only run at low effort', () => {
    const p = choose(said('medium', { runnable: false }));
    expect(pk(p.reviewer)).toBe('sonnet/low');
    expect(lanesOf(p)).toBe('a:sonnet/low b:sonnet/low c:haiku/low');
  });

  test('no pick of any combination goes above the baseline effort of medium', () => {
    for (const size of SIZES) {
      for (const risk of [true, false]) {
        for (const runnable of [true, false]) {
          for (const removes of [true, false]) {
            const p = choose({ complexity: size, risk, runnable, removes });
            const picks = [
              p.reviewer,
              p.escalate,
              ...(p.context ? [p.context] : []),
              ...(p.verify ? [p.verify] : []),
              ...p.lanes,
            ];
            expect(picks.every((x) => x.effort !== 'high')).toBe(true);
            expect(picks.every((x) => x.model !== 'haiku' || x.effort === 'low')).toBe(true);
            if (risk) {
              const opus = [p.reviewer, ...p.lanes.filter((l) => 'ab'.includes(l.id)), ...(p.verify ? [p.verify] : [])];
              expect(opus.every((x) => x.model === 'opus')).toBe(true); // a risk is never judged by a smaller model
            }
          }
        }
      }
    }
  });

  test('lanes that cannot apply are dropped', () => {
    expect(lanesOf(choose(said('small', { runnable: false })))).toBe('a:sonnet/low c:haiku/low');
    expect(lanesOf(choose(said('medium', { runnable: false, removes: false })))).toBe(
      'a:sonnet/low b:sonnet/low c:haiku/low',
    );
    expect(lanesOf(choose(said('small', { removes: true })))).toBe(
      'a:sonnet/low c:haiku/low d:sonnet/low e:sonnet/low',
    );
  });

  test('a small PR runs fewer lanes than a large one', () => {
    const lanes = (s: Size) => choose(said(s, { removes: true })).lanes.length;
    expect(lanes('trivial')).toBe(0);
    expect(lanes('small')).toBeLessThan(lanes('medium'));
  });

  test('a sizing becomes a plan, with the files in the say', () => {
    const text = '{"complexity": "trivial", "risk": false, "runnable": true, "removes": false, "sure": true}';
    expect(planFrom(facts([['src/a.ts', 2]]), text)?.lanes).toEqual([]);
    expect(planFrom(facts([['src/a.ts', 400]]), text)?.complexity).toBe('medium'); // the files size it up
  });
});

describe('what it says about a plan', () => {
  const small = choose(said('small'));

  test('the models line names each model with its effort', () => {
    expect(modelsLine(small)).toBe(
      'Sonnet/low review · Haiku/low context · lanes Sonnet/low a d, Haiku/low c · Sonnet/low verify',
    );
    expect(modelsLine(choose(said('trivial')))).toBe('Sonnet/low review · one pass');
    expect(modelsLine({ ...small, escalated: 2 })).toContain('2 escalated to Opus/medium');
  });

  test('the review body ends with the one models line', () => {
    expect(closing([], '', 'pass', '', 'Sonnet/low review · one pass')).toBe(
      '**Models:** Sonnet/low review · one pass',
    );
    expect(closing([], '', 'pass', '')).toBe('');
  });
});

describe('the brief', () => {
  const opts = { owner: 'Owner', box: '/box', workdir: '', project: 'p', rereview: '', models: MODELS };

  test('names the models and lanes to run, and passes each child its model and effort', () => {
    const text = lead(facts(), { ...opts, plan: choose(said('medium')) });
    expect(text).toContain('This chat runs on Sonnet');
    expect(text).toContain('- the context child: target.model "m-haiku", target.options {"effort": "low"}');
    expect(text).toContain('- lane a: target.model "m-sonnet", target.options {"effort": "medium"}');
    expect(text).toContain('- lane c: target.model "m-haiku", target.options {"effort": "low"}');
    expect(text).toContain('- lane d: target.model "m-sonnet", target.options {"effort": "medium"}');
    expect(text).toContain('- the verify children: target.model "m-sonnet", target.options {"effort": "medium"}');
    expect(text).toContain('Run only lanes a, b, c, d');
    expect(text).toContain('\nd. QA, only when the PR changes behaviour that can be run');
    expect(text).not.toContain('\ne. What the PR takes away.');
    expect(text).toContain('Add "escalated"');
  });

  test('a small PR runs fewer lanes', () => {
    const text = lead(facts(), { ...opts, plan: choose(said('small')) });
    expect(text).toContain('Run only lanes a, c, d');
    expect(text).not.toContain('- lane b:');
    expect(text).not.toContain('\nb. Correctness, traced.');
  });

  test('a risky PR puts its correctness lanes and verify on Opus at medium effort', () => {
    const text = lead(facts(), { ...opts, plan: choose(said('medium', { risk: true })) });
    expect(text).toContain('This chat runs on Opus');
    expect(text).toContain('- lane a: target.model "m-opus", target.options {"effort": "medium"}');
    expect(text).toContain('- lane b: target.model "m-opus", target.options {"effort": "medium"}');
    expect(text).toContain('- the verify children: target.model "m-opus", target.options {"effort": "medium"}');
  });

  test('a lane that is not run leaves its QA out of the hand-over', () => {
    const text = lead(facts(), { ...opts, plan: choose(said('small', { runnable: false })) });
    expect(text).toContain('No QA lane runs on this PR: leave "qa" out of review.json');
    expect(text).not.toContain('The QA child thread reports');
  });

  test('a trivial PR is reviewed in one pass, with no children but the escalation', () => {
    const text = lead(facts(), { ...opts, plan: choose(said('trivial')) });
    expect(text).toContain('Do the work yourself in this chat');
    expect(text).toContain('review yourself in this chat, in one pass, without child threads');
    expect(text).toContain('## 4. Find: yourself, in this chat');
    expect(text).not.toContain('run these as T3 child threads, in parallel');
    expect(text).not.toContain('context.md, at most 60 lines');
    expect(text).not.toContain('- lane a:');
    expect(text).toContain('target.model "m-opus"');
  });

  test('every plan escalates one candidate to an Opus verify child, never redoing the review', () => {
    for (const s of SIZES) {
      const text = lead(facts(), { ...opts, plan: choose(said(s)) }).replace(/\s+/g, ' ');
      expect(text).toContain('Escalate, never redo.');
      expect(text).toContain('a possible security issue, a subtle race or ordering bug, a big blast radius');
      expect(text).toContain(
        'the one candidate goes to one fresh verify child thread on target.model "m-opus", target.options {"effort": "medium"}',
      );
      expect(text).toContain('Do not redo the review or a lane on a bigger model.');
    }
  });

  test('high effort is only the narrow second step of an escalation, for a confirmed serious finding', () => {
    for (const s of SIZES) {
      const text = lead(facts(), { ...opts, plan: choose(said(s, { risk: true })) }).replace(/\s+/g, ' ');
      expect(text.match(/"effort": "high"/g)).toHaveLength(1);
      expect(text).toContain(
        'Only when that child confirms a serious finding (a security hole, data loss, a large blast radius) and still cannot settle it, run that one verify again on target.model "m-opus", target.options {"effort": "high"}',
      );
      expect(text).not.toContain('"effort": "xhigh"');
    }
  });

  test('without a plan it is the brief reviews always had: every lane, no model settings', () => {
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
    expect(text).not.toContain('Escalate, never redo');
    expect(text).not.toContain('"escalated"');
  });
});
