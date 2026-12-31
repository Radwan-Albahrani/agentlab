// What a run's chat hands over, read once its turn finished: a plan (one PR, or split into parts), the work against
// the plan's steps (the completion guard), a fix round, a review verdict, or a question for the owner.
import { describe, expect, test } from 'bun:test';
import { coveredBy, partsOf, readPlan, readReview, readWork } from '#backend/src/features/runs/utils/handoff.ts';

const PLAN = ['Read the redirect', 'Fix it', 'Test it'];
const DONE = [1, 2, 3].map((step) => ({ step, done: true }));

describe('a plan', () => {
  test('is read with its risk, reasons and touches; a question wins over it; anything else is missing', () => {
    expect(readPlan({ plan: PLAN, risk: 'low', reasons: ['small'], touches: ['app/login.py'] })).toMatchObject({
      outcome: 'complete',
      plan: { plan: PLAN, risk: 'low', reasons: ['small'], touches: ['app/login.py'] },
      parts: [],
    });
    expect(readPlan({ plan: PLAN, question: 'Which login?' })).toEqual({ outcome: 'question', text: 'Which login?' });
    expect(readPlan({})).toEqual({ outcome: 'missing' });
    expect(readPlan({ plan: [] })).toEqual({ outcome: 'missing' });
    expect(readPlan({ plan: PLAN, risk: 'odd' })).toMatchObject({ plan: { risk: 'normal' } }); // an unknown risk is normal
  });

  test('keeps a long step and a long reason whole', () => {
    const step = `${'Move the check before the save. '.repeat(30)}End.`;
    const reason = `${'The old release keeps serving. '.repeat(20)}End.`;
    expect(readPlan({ plan: [step], reasons: [reason] })).toMatchObject({ plan: { plan: [step], reasons: [reason] } });
  });

  test('splits into parts only when they cover every step exactly once', () => {
    const two = [
      { title: 'Schema', steps: [1] },
      { title: 'API', steps: [2, 3] },
    ];
    expect(partsOf(PLAN, two)).toEqual(two);
    expect(partsOf(PLAN, [{ title: 'All', steps: [1, 2, 3] }])).toEqual([]); // one part is one PR
    expect(partsOf(PLAN, [two[0], { title: 'API', steps: [2] }] as typeof two)).toEqual([]); // step 3 left out
    expect(partsOf(PLAN, [two[0], { title: 'API', steps: [1, 2, 3] }] as typeof two)).toEqual([]); // step 1 twice
    expect(partsOf(PLAN, [two[0], { title: 'API', steps: [2, 4] }] as typeof two)).toEqual([]); // no step 4
    expect(readPlan({ plan: PLAN, parts: two })).toMatchObject({ outcome: 'complete', parts: two });
    expect(coveredBy(PLAN, two)).toEqual([1]);
    expect(coveredBy(PLAN, [])).toEqual([1, 2, 3]);
  });
});

describe('the work (the completion guard)', () => {
  const pr = { pr: 'acme/app#12', pr_url: 'https://github.com/acme/app/pull/12' };

  test('is taken when every step is done or moved to a new issue with why', () => {
    const steps = [
      { step: 1, done: true },
      { step: 2, done: true },
      { step: 3, moved: 'AGE-9', why: 'needs a design' },
    ];
    expect(readWork({ ...pr, steps }, PLAN, [1, 2, 3], 'work')).toEqual({
      outcome: 'complete',
      pr: { repo: 'acme/app', number: 12, url: pr.pr_url },
      moved: [{ step: 3, issue: 'AGE-9', why: 'needs a design' }],
      result: '',
      met: [],
    });
  });

  test('a step neither done nor moved (or moved without why) is partial, naming each one left', () => {
    const steps = [
      { step: 1, done: true },
      { step: 3, moved: 'AGE-9', why: '' },
    ];
    expect(readWork({ ...pr, steps }, PLAN, [1, 2, 3], 'work')).toEqual({
      outcome: 'partial',
      missing: ['2. Fix it', '3. Test it'],
    });
  });

  test('a hand-over with no pull request is partial too (its steps unread), and an empty one is missing', () => {
    expect(readWork({ steps: DONE }, PLAN, [1, 2, 3], 'work')).toEqual({
      outcome: 'partial',
      missing: [
        'the pull request ("pr": "owner/repo#number", "pr_url")',
        '1. Read the redirect',
        '2. Fix it',
        '3. Test it',
      ],
    });
    expect(readWork({}, PLAN, [1, 2, 3], 'work')).toEqual({ outcome: 'missing' });
    expect(readWork({ question: 'Which branch?' }, PLAN, [1, 2, 3], 'work')).toEqual({
      outcome: 'question',
      text: 'Which branch?',
    });
  });

  test('a split run covers only its part’s steps', () => {
    expect(readWork({ ...pr, steps: [{ step: 1, done: true }] }, PLAN, [1], 'work')).toMatchObject({
      outcome: 'complete',
    });
  });

  test('a fix round needs "fixed", not the steps', () => {
    expect(readWork({ pr: pr.pr, fixed: true }, PLAN, [1, 2, 3], 'fix')).toMatchObject({ outcome: 'complete' });
    expect(readWork({ pr: pr.pr }, PLAN, [1, 2, 3], 'fix')).toEqual({
      outcome: 'partial',
      missing: ['"fixed": true once the findings are fixed'],
    });
  });
});

describe('a plan that ends without a pull request, and what says the issue is done', () => {
  const when = [{ text: 'The ticket exists and is assigned to Sam' }, { text: 'The fix is merged', by_merge: true }];

  test('reads "no_pr" (default false); parts win over it', () => {
    expect(readPlan({ plan: PLAN })).toMatchObject({ plan: { no_pr: false, done_when: [] } });
    expect(readPlan({ plan: PLAN, no_pr: true })).toMatchObject({ plan: { no_pr: true } });
    const parts = [
      { title: 'A', steps: [1] },
      { title: 'B', steps: [2, 3] },
    ];
    expect(readPlan({ plan: PLAN, no_pr: true, parts })).toMatchObject({ plan: { no_pr: false }, parts });
  });

  test('reads the criteria, as sentences or marked; with no pull request the merge meets none', () => {
    expect(readPlan({ plan: PLAN, done_when: ['The import ran', ...when, '', 7] }, true)).toMatchObject({
      outcome: 'complete',
      plan: {
        done_when: [
          { text: 'The import ran', by_merge: false },
          { text: 'The ticket exists and is assigned to Sam', by_merge: false },
          { text: 'The fix is merged', by_merge: true },
        ],
      },
    });
    expect(readPlan({ plan: PLAN, no_pr: true, done_when: when }, true)).toMatchObject({
      plan: { done_when: [{ by_merge: false }, { by_merge: false }] },
    });
  });

  test('a plan asked for criteria is sent back without them, with too many or with a long one', () => {
    expect(readPlan({ plan: PLAN }, true)).toEqual({
      outcome: 'partial',
      missing: ['"done_when": 1 to 5 short, checkable sentences saying when the issue is done'],
    });
    expect(readPlan({ plan: PLAN, done_when: Array.from({ length: 6 }, () => 'x') }, true)).toMatchObject({
      outcome: 'partial',
      missing: ['there are 6 "done_when" sentences: at most 5'],
    });
    expect(readPlan({ plan: PLAN, done_when: ['x'.repeat(301)] }, true)).toMatchObject({
      missing: ['"done_when" 1 is 301 characters: at most 300'],
    });
    expect(readPlan({ plan: PLAN })).toMatchObject({ outcome: 'complete' }); // not asked: not needed
  });

  const criteria = [{ text: 'Filed' }, { text: 'Assigned to Sam' }];
  const met = [
    { n: 1, met: 'ACME-12' },
    { n: 2, met: 'see ACME-12' },
  ];
  const read = (got: Record<string, unknown>, mayEnd = true) =>
    readWork(got, PLAN, [1, 2, 3], 'work', { mayEnd, criteria });

  test('a result with every step and every proof is taken in place of the pull request', () => {
    expect(read({ result: ' Filed ACME-12. ', steps: DONE, done_when: met })).toEqual({
      outcome: 'complete',
      pr: null,
      result: 'Filed ACME-12.',
      moved: [],
      met,
    });
  });

  test('a criterion with no proof, or an empty one, sends the result back naming it', () => {
    const got = read({ result: 'Filed', steps: DONE, done_when: [met[0], { n: 2, met: '  ' }] });
    expect(got).toEqual({
      outcome: 'partial',
      missing: ['how "done_when" 2 is met ({"n": 2, "met": "..."}): Assigned to Sam'],
    });
  });

  test('neither a pull request nor a result names both ways; a long result is sent back, never cut', () => {
    const none = read({ steps: DONE });
    expect(none.outcome === 'partial' && none.missing[0]).toContain('or "result"');
    const long = read({ result: 'x'.repeat(8001), steps: DONE, done_when: met });
    expect(long).toMatchObject({ missing: ['a "result" of at most 8000 characters (yours is 8001)'] });
  });

  test('where a result is not taken (a followed run, a fix) only a pull request is', () => {
    const got = read({ result: 'Nothing to do', steps: DONE }, false);
    expect(got.outcome === 'partial' && got.missing[0]).toBe('the pull request ("pr": "owner/repo#number", "pr_url")');
    expect(readWork({ result: 'x', fixed: true }, PLAN, [1], 'fix', { mayEnd: true })).toMatchObject({
      outcome: 'partial',
    });
  });

  test('a pull request wins over a result, and may prove some criteria already', () => {
    const got = read({ pr: 'acme/api#7', pr_url: '', result: 'done', steps: DONE, done_when: [met[1]] });
    expect(got).toMatchObject({ outcome: 'complete', result: '', met: [met[1]], pr: { repo: 'acme/api', number: 7 } });
  });
});

describe('a review', () => {
  test('is a verdict with its findings; anything else is missing', () => {
    expect(
      readReview({ verdict: 'changes', summary: 'one bug', findings: [{ title: 'Off by one', line: 3 }, 'junk'] }),
    ).toEqual({
      outcome: 'complete',
      verdict: 'changes',
      summary: 'one bug',
      findings: [{ title: 'Off by one', path: '', line: '3', body: '' }],
      advised: 0,
      escalations: [],
    });
    expect(readReview({ verdict: 'maybe' })).toEqual({ outcome: 'missing' });
  });

  test('keeps the climbs that name who asked and why, and drops the rest', () => {
    const got = readReview({
      verdict: 'approve',
      escalations: [
        { to: 'deep', by: ' lane b ', reason: 'too subtle' },
        { to: 'top', by: 'deep lane b', reason: 'a race' },
        { to: 'quick', by: 'x', reason: 'y' },
        'junk',
      ],
    });
    expect(got.outcome === 'complete' && got.escalations).toEqual([
      { to: 'deep', by: 'lane b', reason: 'too subtle' },
      { to: 'top', by: 'deep lane b', reason: 'a race' },
    ]);
  });
});
