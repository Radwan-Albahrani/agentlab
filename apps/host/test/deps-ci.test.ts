// The dependency run's machine (every state and its way out), the attribution of a red CI run, and the CI it is
// decided by against a fake GitHub: main fetched and checked out, the signed commit, the push, and a run's verdict job
// by job with why it failed.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attribute } from '../src/deps/attribute.ts';
import { githubCi, githubRepo, problems, whyFailed, WORKFLOW } from '../src/deps/ci.ts';
import {
  begin,
  MAX_ALONE,
  MAX_PUSHES,
  move,
  PUSH_RETRY_MS,
  restore,
  save,
  stateOf,
  type Failure,
  type JobResult,
  type RunEvent,
  type RunSnapshot,
  type Verdict,
} from '../src/deps/machine.ts';
import type { Candidate } from '../src/deps/upgrade.ts';
import { fakeHost } from './helpers.ts';

const npm = (name: string): Candidate => ({ kind: 'npm', name, from: '1.0.0', to: '2.0.0' });
const run = (events: RunEvent[], from: RunSnapshot = begin(0)): RunSnapshot =>
  events.reduce((s, e) => move(s, e), from);
const found = (candidates: Candidate[]): RunEvent => ({ type: 'found', main: 'm1', base: 'b1', candidates });
const pushed: RunEvent = { type: 'pushed', branch: 'deps/x', sha: 's1', at: 1 };
const job = (name: string, ok: boolean | null, url = `u/${name}`): JobResult => ({ name, ok, url });
const red = (...names: string[]): RunEvent => ({
  type: 'ci_failed',
  failure: { url: 'u', log: 'red', jobs: [job('types', true), ...names.map((n) => job(n, false))] },
});
const reruns: RunEvent = {
  type: 'reruns_pushed',
  rerun: { branch: 'deps/x-rerun', sha: 'r1' },
  control: { branch: 'deps/x-control', sha: 'k1' },
  at: 2,
};
const verdict = (v: Partial<Verdict>): RunEvent => ({
  type: 'judged',
  verdict: { upgrade: [], url: '', log: '', flakes: [], baseRed: [], ...v },
});
const upgradeAtFault = verdict({ upgrade: ['tests'], url: 'r', log: 'tests failed twice' });
const flaky = verdict({ flakes: [{ job: 'browser', url: 'u/browser', kind: 'flaky', log: 'red' }] });
const mainRed = verdict({
  flakes: [{ job: 'browser', url: 'k/browser', kind: 'main', log: 'red' }],
  baseRed: ['browser'],
});
// one CI try that goes red and has its red jobs rerun
const redTry: RunEvent[] = [{ type: 'local_ok' }, pushed, red('tests'), reruns];

describe('the run machine', () => {
  test('together and green: main and its base found, checked here, pushed, CI passed, taken', () => {
    const states: string[] = [];
    let s = begin(5);
    for (const e of [
      found([npm('a'), npm('b')]),
      { type: 'local_ok' },
      pushed,
      { type: 'ci_passed', url: 'u' },
      { type: 'accepted' },
    ] as RunEvent[]) {
      s = move(s, e);
      states.push(stateOf(s));
    }
    expect(states).toEqual(['checking', 'pushing', 'awaiting_ci', 'accepting', 'done']);
    expect(s.context).toMatchObject({ startedAt: 5, main: 'm1', base: 'b1', branch: 'deps/x', sha: 's1' });
    expect(s.context.passed.map((c) => c.name)).toEqual(['a', 'b']);
  });

  test('nothing newer: done at once, its main kept; main out of reach: failed, saying why', () => {
    expect(stateOf(run([found([])]))).toBe('done');
    expect(run([found([])]).context.main).toBe('m1');
    const failed = run([{ type: 'unreachable', reason: 'git fetch: no route' }]);
    expect([stateOf(failed), failed.context.error]).toEqual([
      'failed',
      'could not start from main: git fetch: no route',
    ]);
  });

  test('a red run is attributed before anything is held: its red jobs rerun with and without the upgrade', () => {
    const s = run([found([npm('a')]), ...redTry]);
    expect(stateOf(s)).toBe('awaiting_reruns');
    expect(s.context.failure?.jobs.filter((j) => j.ok === false).map((j) => j.name)).toEqual(['tests']);
    expect([s.context.rerun?.sha, s.context.control?.sha, s.context.pushedAt]).toEqual(['r1', 'k1', 2]);
  });

  test('red on the upgrade twice and green without it: one upgrade alone is held, nothing taken', () => {
    const s = run([found([npm('a')]), ...redTry, upgradeAtFault]);
    expect(stateOf(s)).toBe('done');
    expect(s.context.held).toEqual([{ candidate: npm('a'), check: 'ci', log: 'tests failed twice', url: 'r' }]);
    expect([s.context.passed, s.context.failure, s.context.rerun]).toEqual([[], null, null]);
  });

  test('a flake or main’s own failure is not the upgrade’s: taken, the flake kept, the base’s red job remembered', () => {
    const taken = run([found([npm('a')]), ...redTry, flaky]);
    expect(stateOf(taken)).toBe('accepting');
    expect(taken.context.passed).toEqual([npm('a')]);
    expect(taken.context.flakes.map((f) => [f.job, f.kind])).toEqual([['browser', 'flaky']]);
    const onMain = run([found([npm('a')]), ...redTry, mainRed]);
    expect(stateOf(onMain)).toBe('accepting');
    expect(onMain.context.baseRed).toEqual(['browser']);
  });

  test('a set of many held is bisected: each alone on what passed, attributed the same way, capped, the rest deferred', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map(npm);
    let s = run([found(six), ...redTry, upgradeAtFault]);
    expect(stateOf(s)).toBe('checking');
    expect([s.context.phase, s.context.alone?.name, s.context.tries]).toEqual(['alone', 'a', 1]);
    s = run([...redTry, upgradeAtFault], s); // a is the upgrade's
    expect(s.context.held.map((h) => h.candidate.name)).toEqual(['a']);
    s = run([{ type: 'local_ok' }, pushed, { type: 'ci_passed', url: 'u' }], s); // b passes
    expect(s.context.trying.map((c) => c.name)).toEqual(['b', 'c']);
    s = run([...redTry, flaky], s); // c is red, but a flake: taken
    expect(s.context.passed.map((c) => c.name)).toEqual(['b', 'c']);
    s = run([{ type: 'local_failed', check: 'typecheck', log: 'TS2322' }], s); // d fails here
    expect(stateOf(s)).toBe('accepting');
    expect(s.context.tries).toBe(MAX_ALONE);
    expect(s.context.held.map((h) => [h.candidate.name, h.check])).toEqual([
      ['a', 'ci'],
      ['d', 'typecheck'],
    ]);
    expect(s.context.deferred.map((c) => c.name)).toEqual(['e', 'f']);
    expect(s.context.flakes.map((f) => f.job)).toEqual(['browser']);
  });

  test('a job red on the base already this run is the base’s at once: no reruns, the flake not counted twice', () => {
    // together: tests is the set's, browser red on the base too
    const both = verdict({
      upgrade: ['tests'],
      flakes: [{ job: 'browser', url: 'k/browser', kind: 'main', log: 'red' }],
      baseRed: ['browser'],
    });
    let s = run([found([npm('a'), npm('b')]), ...redTry, both]);
    expect(stateOf(s)).toBe('checking');
    s = run([{ type: 'local_ok' }, pushed, red('browser')], s);
    expect(stateOf(s)).toBe('checking'); // a passed, b is next
    expect(s.context.passed).toEqual([npm('a')]);
    expect(s.context.flakes.map((f) => f.job)).toEqual(['browser']);
    // a red job of its own still goes to the reruns
    s = run([{ type: 'local_ok' }, pushed, red('browser', 'tests')], s);
    expect(stateOf(s)).toBe('attributing');
  });

  test('a failed check here: a set of many is bisected, one upgrade alone is held', () => {
    expect(stateOf(run([found([npm('a'), npm('b')]), { type: 'local_failed', check: 'install', log: 'x' }]))).toBe(
      'checking',
    );
    const one = run([found([npm('a')]), { type: 'local_failed', check: 'install', log: 'x' }]);
    expect([stateOf(one), one.context.held[0]?.check]).toEqual(['done', 'install']);
  });

  test('a push that fails waits and is tried again, a capped number of times, then the run fails', () => {
    const fail: RunEvent = { type: 'push_failed', reason: 'denied', retryable: true, at: 100 };
    let s = run([found([npm('a')]), { type: 'local_ok' }, fail]);
    expect([stateOf(s), s.context.retryAt]).toEqual(['push_failed', 100 + PUSH_RETRY_MS]);
    for (let i = 2; i < MAX_PUSHES; i += 1) s = run([{ type: 'retry_push' }, fail], s);
    s = run([{ type: 'retry_push' }, fail], s);
    expect([stateOf(s), s.context.error]).toEqual(['failed', 'could not push the branch for CI: denied']);
    // a push that can never work fails at once
    const never = run([found([npm('a')]), { type: 'local_ok' }, { ...fail, retryable: false }]);
    expect(stateOf(never)).toBe('failed');
    // the reruns' push the same way, back to attributing
    let r = run([found([npm('a')]), { type: 'local_ok' }, pushed, red('browser'), fail]);
    expect(stateOf(r)).toBe('rerun_push_failed');
    r = run([{ type: 'retry_push' }], r);
    expect(stateOf(r)).toBe('attributing');
    expect(stateOf(run([reruns], r))).toBe('awaiting_reruns');
  });

  test('CI that never finishes defers what it was deciding: the whole set together, one upgrade alone', () => {
    const timeout: RunEvent = { type: 'ci_timeout', reason: 'CI on deps/x did not finish within 2 h' };
    const together = run([found([npm('a'), npm('b')]), { type: 'local_ok' }, pushed, timeout]);
    expect(stateOf(together)).toBe('done');
    expect(together.context.deferred.map((c) => c.name)).toEqual(['a', 'b']);
    expect(together.context.notes).toEqual(['CI on deps/x did not finish within 2 h']);
    let alone = run([found([npm('a'), npm('b')]), ...redTry, upgradeAtFault, { type: 'local_ok' }, pushed, timeout]);
    expect([stateOf(alone), alone.context.alone?.name]).toEqual(['checking', 'b']);
    alone = run([{ type: 'local_ok' }, pushed, { type: 'ci_passed', url: 'u' }], alone);
    expect(stateOf(alone)).toBe('accepting');
    expect(alone.context.deferred.map((c) => c.name)).toEqual(['a']);
    // reruns that never finish: the same
    const stuck = run([found([npm('a')]), ...redTry, timeout]);
    expect([stateOf(stuck), stuck.context.failure]).toEqual(['done', null]);
  });

  test('past the run’s deadline, what passed is taken and the rest deferred, from wherever it waits', () => {
    const deadline: RunEvent = { type: 'deadline', reason: 'the run reached its 8 h' };
    const passedOne = run([
      found([npm('a'), npm('b'), npm('c')]),
      ...redTry,
      upgradeAtFault,
      { type: 'local_ok' },
      pushed,
      { type: 'ci_passed', url: 'u' }, // a passed alone
      { type: 'local_ok' },
      pushed,
    ]);
    const late = run([deadline], passedOne);
    expect(stateOf(late)).toBe('accepting');
    expect(late.context.passed).toEqual([npm('a')]);
    expect(late.context.deferred.map((c) => c.name)).toEqual(['b', 'c']);
    expect(late.context.notes).toEqual(['the run reached its 8 h']);
    expect(stateOf(run([found([npm('a')]), ...redTry, deadline]))).toBe('done');
    const pushing = run([
      found([npm('a')]),
      { type: 'local_ok' },
      { type: 'push_failed', reason: 'x', retryable: true, at: 1 },
    ]);
    expect(run([deadline], pushing).context.deferred).toEqual([npm('a')]);
  });

  test('a move the machine does not list throws; a saved run comes back where it was', () => {
    expect(() => move(begin(0), { type: 'accepted' })).toThrow('a dependency run in finding cannot take accepted');
    const waiting = run([found([npm('a')]), ...redTry]);
    const resumed = restore(JSON.parse(JSON.stringify(save(waiting))) as ReturnType<typeof save>);
    expect(stateOf(resumed)).toBe('awaiting_reruns');
    expect(resumed.context.failure?.url).toBe('u');
    expect(stateOf(move(resumed, flaky))).toBe('accepting');
    expect(() => restore({ state: 'bisecting', context: waiting.context })).toThrow('no state it can rest in');
  });
});

describe('attribution', () => {
  const first: Failure = {
    url: 'https://ci/1',
    log: 'CI run: https://ci/1\nfailed job: browser',
    jobs: [job('types', true), job('browser', false, 'https://ci/1/browser')],
  };
  const decided = (url: string, ok: boolean | null) => ({
    url,
    log: ok === false ? `CI run: ${url}\nfailed job: browser` : '',
    jobs: [job('types', null), job('browser', ok, `${url}/browser`)],
  });

  test('red on the candidate again and green on the base: the upgrade’s, with the rerun as its proof', () => {
    expect(attribute(first, decided('https://ci/2', false), decided('https://ci/3', true))).toEqual({
      upgrade: ['browser'],
      url: 'https://ci/2',
      log: 'browser failed with the upgrade twice and passed without it.\nCI run: https://ci/2\nfailed job: browser',
      flakes: [],
      baseRed: [],
    });
  });

  test('red on the base too: main’s own failure, never the upgrade’s, its control job linked', () => {
    const v = attribute(first, decided('https://ci/2', false), decided('https://ci/3', false));
    expect(v.upgrade).toEqual([]);
    expect(v.flakes.map((f) => [f.job, f.kind, f.url])).toEqual([['browser', 'main', 'https://ci/3/browser']]);
    expect(v.baseRed).toEqual(['browser']);
  });

  test('green when run again: a flake, linked to the job that failed', () => {
    const v = attribute(first, decided('https://ci/2', true), decided('https://ci/3', true));
    expect(v.upgrade).toEqual([]);
    expect(v.flakes.map((f) => [f.job, f.kind, f.url])).toEqual([['browser', 'flaky', 'https://ci/1/browser']]);
    // green again on the candidate though red on the base: still main's
    expect(attribute(first, decided('u', true), decided('k', false)).flakes[0]?.kind).toBe('main');
  });

  test('a rerun or control that never ran the job cannot clear the upgrade', () => {
    expect(attribute(first, decided('https://ci/2', false), decided('https://ci/3', null)).upgrade).toEqual([
      'browser',
    ]);
    expect(attribute(first, decided('https://ci/2', null), decided('https://ci/3', true)).upgrade).toEqual(['browser']);
  });
});

describe('CI on GitHub', () => {
  test('the repo from the checkout’s origin', () => {
    expect(githubRepo('https://github.com/acme/agentlab.git\n')).toBe('acme/agentlab');
    expect(githubRepo('git@github.com:acme/agentlab.git')).toBe('acme/agentlab');
    expect(githubRepo('https://gitlab.com/acme/agentlab.git')).toBeUndefined();
  });

  test('main is fetched and checked out, a set committed signed on its parent and pushed, with the home’s git', async () => {
    const fake = fakeHost();
    const files = mkdtempSync(join(tmpdir(), 'tried-'));
    mkdirSync(join(files, 'apps', 'host'), { recursive: true });
    writeFileSync(join(files, 'package.json'), '{}');
    writeFileSync(join(files, 'apps', 'host', 'package.json'), '{}');
    const stdin: string[] = [];
    fake.answer = (cmd, opts) => {
      if (opts.stdin) stdin.push(opts.stdin);
      if (cmd[1] === 'rev-parse') return { code: 0, out: 'm1\n' };
      if (cmd[1] === 'hash-object') return { code: 0, out: 'b1\nb2' };
      if (cmd[1] === 'write-tree') return { code: 0, out: 't1' };
      if (cmd[1] === 'commit-tree') return { code: 0, out: 'c1\n' };
      return { code: 0, out: '' };
    };
    const ci = githubCi(fake.host, { repo: 'acme/agentlab', home: '/home/owner', gitDir: '/data/deps/git' });
    expect(await ci.main()).toBe('m1');
    await ci.checkout('m1', '/data/deps/base');
    expect(await ci.commit(files, 'base1', 'build(deps): zod 4.7.0')).toBe('c1');
    expect(await ci.push('c1', 'deps/2026-12-03-ab')).toEqual({ ok: true });
    const git = fake.calls.map((c) => c.cmd.slice(1).join(' '));
    expect(git).toEqual([
      'init --bare --quiet /data/deps/git',
      'fetch --quiet --depth=1 --no-tags https://github.com/acme/agentlab.git refs/heads/main',
      'rev-parse FETCH_HEAD',
      'read-tree m1',
      '--work-tree=/data/deps/base checkout-index --all --force',
      'read-tree base1',
      `hash-object -w -- ${join(files, 'apps/host/package.json')} ${join(files, 'package.json')}`,
      'update-index --add --index-info',
      'write-tree',
      'commit-tree -S -p base1 -m build(deps): zod 4.7.0 t1',
      'push --quiet https://github.com/acme/agentlab.git +c1:refs/heads/deps/2026-12-03-ab',
    ]);
    expect(stdin).toEqual(['100644 b1\tapps/host/package.json\n100644 b2\tpackage.json\n']);
    for (const c of fake.calls) {
      expect(c.opts.env).toMatchObject({ HOME: '/home/owner', GIT_DIR: '/data/deps/git', GIT_TERMINAL_PROMPT: '0' });
    }
    // a home that can't sign never commits; a refused push says why
    fake.answer = (cmd) =>
      cmd[1] === 'commit-tree' || cmd[1] === 'push'
        ? { code: 128, out: 'error: user.signingkey needs to be set' }
        : { code: 0, out: '' };
    expect((await ci.commit(files, 'base1', 'm').catch((e: unknown) => e as Error)) as Error).toMatchObject({
      message: 'git commit-tree: error: user.signingkey needs to be set',
    });
    expect(await ci.push('c1', 'deps/x')).toEqual({
      ok: false,
      reason: 'git push: error: user.signingkey needs to be set',
    });
  });

  test('CI’s verdict: its CI workflow run on the commit, job by job; a red one says which job failed and why', async () => {
    const fake = fakeHost();
    const runs = (status: string, conclusion: string | null) =>
      JSON.stringify({
        workflow_runs: [
          { id: 5, path: '.github/workflows/other.yml', status: 'completed', conclusion: 'failure' },
          { id: 7, path: WORKFLOW, status, conclusion, html_url: 'https://github.com/acme/agentlab/actions/runs/7' },
        ],
      });
    const answers: Record<string, string> = {};
    fake.answer = (cmd, opts) => {
      expect(opts.env).toMatchObject({ HOME: '/home/owner' });
      return { code: 0, out: answers[cmd.slice(0, 3).join(' ')] ?? '{}' };
    };
    const ci = githubCi(fake.host, { repo: 'acme/agentlab', home: '/home/owner', gitDir: '/g' });
    const list = 'gh api repos/acme/agentlab/actions/runs?head_sha=c1&per_page=30';
    const url = 'https://github.com/acme/agentlab/actions/runs/7';
    const jobsOf = 'gh api repos/acme/agentlab/actions/runs/7/jobs?per_page=100';
    expect(await ci.status('c1')).toEqual({ state: 'pending', url: '' });
    answers[list] = runs('in_progress', null);
    expect(await ci.status('c1')).toEqual({ state: 'pending', url });
    answers[list] = runs('completed', 'success');
    answers[jobsOf] = JSON.stringify({
      jobs: [
        { id: 68, name: 'types', conclusion: 'success', html_url: `${url}/job/68` },
        { id: 69, name: 'browser (1/12)', conclusion: 'success', html_url: `${url}/job/69` },
        { id: 70, name: 'browser (2/12)', conclusion: 'skipped', html_url: `${url}/job/70` },
        { id: 72, name: 'ci-ok', conclusion: 'success' },
      ],
    });
    // by kind: a job's shards are one, not run when any of them was not
    expect(await ci.status('c1')).toEqual({
      state: 'passed',
      url,
      jobs: [
        { name: 'types', ok: true, url: `${url}/job/68` },
        { name: 'browser', ok: null, url: `${url}/job/70` },
      ],
    });
    answers[list] = runs('completed', 'failure');
    answers[jobsOf] = JSON.stringify({
      jobs: [
        { id: 70, name: 'lint (workspace 1/6)', conclusion: 'success', html_url: `${url}/job/70` },
        { id: 74, name: 'tests (1/2)', conclusion: 'success', html_url: `${url}/job/74` },
        { id: 71, name: 'tests (2/2)', conclusion: 'failure', html_url: `${url}/job/71` },
        { id: 73, name: 'image (apps/gate)', conclusion: 'success', html_url: `${url}/job/73` },
        { id: 72, name: 'ci-ok', conclusion: 'failure' },
      ],
    });
    answers['gh api repos/acme/agentlab/actions/jobs/71/logs'] = [
      '2026-12-05T10:00:00.0000000Z (pass) a',
      '2026-12-05T10:00:01.0000000Z (fail) deps > holds [3ms]',
      '2026-12-05T10:00:02.0000000Z  1 fail',
    ].join('\n');
    expect(await ci.status('c1')).toEqual({
      state: 'failed',
      url,
      log: `CI run: ${url}\nfailed job: tests (2/2)\n(fail) deps > holds [3ms]`,
      jobs: [
        { name: 'lint (workspace)', ok: true, url: `${url}/job/70` },
        { name: 'tests', ok: false, url: `${url}/job/71` },
        { name: 'image (apps/gate)', ok: true, url: `${url}/job/73` },
      ],
    });
  });

  test('a log says why: failed tests, lint findings with where, type errors; else its last lines', () => {
    expect(whyFailed('2026-12-05T10:00:00Z one\n2026-12-05T10:00:01Z two\n')).toBe('one\ntwo');
    const lint = [
      '2026-12-05T10:00:00Z $ oxlint --type-aware',
      '2026-12-05T10:00:01Z   x typescript-eslint(no-meaningless-void-operator): void operator is useless here',
      '2026-12-05T10:00:01Z    ,-[apps/x.test.ts:12:5]',
      '2026-12-05T10:00:01Z 11 |   foo();',
      "2026-12-05T10:00:02Z apps/y.ts(3,7): error TS2322: Type 'a' is not assignable",
    ].join('\n');
    const why = whyFailed(lint);
    expect(why).toContain('x typescript-eslint(no-meaningless-void-operator): void operator is useless here');
    expect(why).toContain(',-[apps/x.test.ts:12:5]');
    expect(why).not.toContain('11 |');
    expect(problems(why)).toEqual([
      'apps/x.test.ts:12 void operator is useless here (no-meaningless-void-operator)',
      "apps/y.ts:3 Type 'a' is not assignable (TS2322)",
    ]);
  });
});
