// What a triage and a PR's reading hand over about the owner's next step, and the one place that says where a failing
// claim stands.
import { describe, expect, test } from 'bun:test';
import { claimStanding, openSteps, type StandingFacts } from '@agentlab/core/watch-rules';
import { withAsked, withManual } from '#backend/src/features/watches/utils/owner-steps.ts';
import { cleanCommand, Handover, Triage } from '#backend/src/features/watches/utils/spec.ts';

const issue = (more: Record<string, unknown> = {}) =>
  Triage.parse({ issues: [{ ref: 'claim/a', verdict: 'ours', summary: 'Broke.', ...more }] }).issues[0];

describe('what a triage hands over', () => {
  test('with the new fields: a plain sentence cut to 160, an ISO time read as epoch ms', () => {
    const got = issue({
      happened: `The job\n failed. ${'x'.repeat(300)}`,
      next: { who: 'you', text: 'Run it', command: 'make backfill', by: '2027-01-15T18:00:00+01:00' },
    });
    expect([got?.happened.length, got?.happened.startsWith('The job failed.')]).toEqual([160, true]);
    expect(got?.next).toEqual({ who: 'you', text: 'Run it', command: 'make backfill', by: 1_800_032_400_000 });
  });

  test('without them, or with a next step that does not parse, the verdict still counts', () => {
    expect([issue()?.happened, issue()?.next]).toEqual(['', null]);
    expect(issue({ next: { who: 'them' } })?.next).toBeNull();
    expect(issue({ next: { who: 'nobody', text: 'Runs at 6', by: 'soon' } })?.next).toEqual({
      who: 'nobody',
      text: 'Runs at 6',
      command: '',
      by: 0,
    });
  });

  test('a command is one line with nothing hidden in it, else none: never cut or joined', () => {
    expect(cleanCommand('  make backfill\n')).toBe('make backfill');
    for (const bad of ['make a\nrm -rf /tmp/x', 'make \u202Ea', 'make \u0007', `echo ${'x'.repeat(500)}`])
      expect(cleanCommand(bad)).toBe('');
  });

  test('a decision is kept with the recommended option first and no command; with one real option it is a plain step', () => {
    const option = (label: string) => ({ label, effect: 'It happens.' });
    const next = (options: unknown[], recommended = 'Keep') =>
      issue({ next: { who: 'you', text: 'Keep them?', command: 'rm x', decision: { options, recommended, why: 'w' } } })
        ?.next;
    expect(next([option('Drop | all'), option('Keep'), option('Keep')])).toMatchObject({
      command: '',
      decision: {
        why: 'w',
        options: [
          { label: 'Keep', effect: 'It happens.', work: true },
          { label: 'Drop / all', effect: 'It happens.', work: true },
        ],
      },
    });
    expect(next([option('Keep')])).toMatchObject({ command: 'rm x', decision: undefined });
    expect(next('none' as never)?.decision).toBeUndefined();
  });

  test('a PR’s manual steps: at most five, one that does not parse left out', () => {
    const steps = (manual_steps?: unknown) => Handover.parse({ manual_steps }).manual_steps.map((s) => s.text);
    expect(steps()).toEqual([]);
    expect(steps('none')).toEqual([]);
    expect(steps([{ command: 'x' }, ...Array.from({ length: 7 }, (_, i) => ({ text: `Step ${i}` }))])).toEqual([
      'Step 0',
      'Step 1',
      'Step 2',
      'Step 3',
      'Step 4',
    ]);
  });
});

describe('the owner’s steps', () => {
  const manual = [{ text: 'Run the backfill', command: 'make backfill', why: '', when: 'after deploy' }];
  const next = { who: 'you' as const, text: 'Backfill now', command: 'make backfill', by: 5 };

  test('the same command is one step, whoever names it, and stays done when the PR is read again', () => {
    const asked = withAsked(withManual([], manual), 'w/claim/a', next);
    expect(asked.map((s) => [s.hits, s.by])).toEqual([[['w/claim/a'], 5]]);
    const done = asked.map((s) => ({ ...s, doneAt: 10 }));
    expect(withManual(done, manual).map((s) => s.doneAt)).toEqual([10]);
    // a later issue that needs the same command does not ask twice
    expect(withAsked(done, 'w/claim/b', next).map((s) => [s.doneAt, s.hits.length])).toEqual([[10, 2]]);
    expect(withAsked(done, 'w/claim/b', { ...next, who: 'nobody' })).toBe(done);
  });
});

describe('where a failing claim stands', () => {
  const facts = (
    fix: { state: string; verdict: string; card?: string } | null,
    more: Partial<StandingFacts> & { next?: { who: 'you' | 'nobody'; by: number } } = {},
  ): StandingFacts => ({
    state: 'watching',
    releasedAt: 1,
    claims: [{ id: 'a', state: 'failing', checkedAt: 50 }],
    hits: [{ id: 'h', claim: 'a', first: 1, next: more.next ?? null, fix: fix && { card: '', ...fix } }],
    steps: [],
    ...more,
  });
  const at = (f: StandingFacts) => claimStanding(f, f.claims[0] as StandingFacts['claims'][number], 100);
  const notOurs = { state: 'dismissed', verdict: 'not_ours' };

  test('not working only while nothing is known, or it is ours and unfixed', () => {
    expect(at(facts(null))).toBe('broken');
    expect(at(facts({ state: 'triage', verdict: '' }))).toBe('broken');
    expect(at(facts({ state: 'declined', verdict: 'ours' }))).toBe('broken');
    expect(at(facts({ state: 'drafting', verdict: 'ours' }))).toBe('fixing');
    expect(at(facts({ state: 'waiting_owner', verdict: 'ours' }))).toBe('needs_you');
    expect(at(facts(notOurs))).toBe('not_ours');
    expect(at(facts(notOurs, { next: { who: 'nobody', by: 200 } }))).toBe('waiting');
    expect(at(facts({ state: 'dismissed', verdict: 'noise' }))).toBe('noise');
  });

  test('an open step needs you; done, it waits for the next check', () => {
    const step = (doneAt: number) => [{ id: 's', hits: ['h'], command: '', doneAt }];
    expect(at(facts(notOurs, { steps: step(0) }))).toBe('needs_you');
    expect(at(facts(notOurs, { steps: step(60) }))).toBe('checking');
    expect(at(facts(notOurs, { steps: step(40) }))).toBe('not_ours');
  });

  test('what to decide about an issue filed elsewhere is asked there; a command to run is still asked here', () => {
    const filed = { ...notOurs, card: 'https://hub.example.com/docket/AB-9' };
    const steps = (command: string) => [{ id: 's', hits: ['h'], command, doneAt: 0 }];
    expect(openSteps(facts(filed, { steps: steps('') }))).toEqual([]);
    expect(at(facts(filed, { steps: steps('') }))).toBe('not_ours');
    expect(openSteps(facts(filed, { steps: steps('make backfill') }))).toHaveLength(1);
    expect(openSteps(facts({ ...filed, verdict: 'ours' }, { steps: steps('') }))).toHaveLength(1);
  });

  test('no step is asked before the release or once the watch is over', () => {
    const steps = [{ id: 's', hits: [], command: '', doneAt: 0 }];
    expect(openSteps(facts(null, { steps }))).toHaveLength(1);
    expect(openSteps(facts(null, { steps, releasedAt: 0 }))).toEqual([]);
    expect(openSteps(facts(null, { steps, state: 'stopped' }))).toEqual([]);
  });
});
