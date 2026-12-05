// The dependency run's machine (every state and its way out) and the CI it is decided by, against a fake GitHub: the
// signed commit on the release's commit, the push, and reading a run's verdict and why it failed.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubCi, githubRepo, whyFailed, WORKFLOW } from '../src/deps/ci.ts';
import {
  begin,
  MAX_ALONE,
  MAX_PUSHES,
  move,
  PUSH_RETRY_MS,
  restore,
  save,
  stateOf,
  type RunEvent,
  type RunSnapshot,
} from '../src/deps/machine.ts';
import type { Candidate } from '../src/deps/upgrade.ts';
import { fakeHost } from './helpers.ts';

const npm = (name: string): Candidate => ({ kind: 'npm', name, from: '1.0.0', to: '2.0.0' });
const run = (events: RunEvent[], from: RunSnapshot = begin('abc-1', 'abc')): RunSnapshot =>
  events.reduce((s, e) => move(s, e), from);
const pushed: RunEvent = { type: 'pushed', branch: 'deps/x', sha: 's1', at: 1 };

describe('the run machine', () => {
  test('together and green: found, checked here, pushed, CI passed, taken', () => {
    const states: string[] = [];
    let s = begin('abc-1', 'abc');
    for (const e of [
      { type: 'found', candidates: [npm('zod'), npm('bullmq')] },
      { type: 'local_ok' },
      pushed,
      { type: 'ci_passed', url: 'u' },
      { type: 'accepted' },
    ] as RunEvent[]) {
      s = move(s, e);
      states.push(stateOf(s));
    }
    expect(states).toEqual(['checking', 'pushing', 'awaiting_ci', 'accepting', 'done']);
    expect(s.context.passed.map((c) => c.name)).toEqual(['zod', 'bullmq']);
    expect(s.context.branch).toBe(''); // its branch is gone once CI said
  });

  test('nothing newer: done at once', () => {
    expect(stateOf(run([{ type: 'found', candidates: [] }]))).toBe('done');
  });

  test('a red set is bisected: each alone on what passed, a capped number of CI runs, the rest for the next run', () => {
    const found = ['a', 'b', 'c', 'd', 'e', 'f'].map(npm);
    let s = run([{ type: 'found', candidates: found }, { type: 'local_ok' }, pushed]);
    s = move(s, { type: 'ci_failed', url: 'u0', log: 'red' });
    expect(stateOf(s)).toBe('controlling');
    // the base alone passes: the failure is the set's, so it is bisected
    s = run([pushed, { type: 'ci_passed', url: 'c0' }], s);
    expect(stateOf(s)).toBe('checking');
    expect(s.context).toMatchObject({ phase: 'alone', tries: 1, alone: npm('a'), trying: [npm('a')], held: [] });
    // a passes: b is tried on top of it
    s = run([{ type: 'local_ok' }, pushed, { type: 'ci_passed', url: 'u1' }], s);
    expect(s.context.trying.map((c) => c.name)).toEqual(['a', 'b']);
    // b fails here, c fails on CI, d passes: the cap reached, e and f wait
    s = run(
      [
        { type: 'local_failed', check: 'typecheck', log: 'TS2322' },
        { type: 'local_ok' },
        pushed,
        { type: 'ci_failed', url: 'u3', log: '(fail) c' },
        { type: 'local_ok' },
        pushed,
        { type: 'ci_passed', url: 'u4' },
      ],
      s,
    );
    expect(stateOf(s)).toBe('accepting');
    expect(s.context.tries).toBe(MAX_ALONE);
    expect(s.context.passed.map((c) => c.name)).toEqual(['a', 'd']);
    expect(s.context.held.map((h) => [h.candidate.name, h.check, h.url])).toEqual([
      ['b', 'typecheck', ''],
      ['c', 'ci', 'u3'],
    ]);
    expect(s.context.deferred.map((c) => c.name)).toEqual(['e', 'f']);
  });

  test('one upgrade alone that fails is held, never bisected; nothing passed ends the run', () => {
    const s = run([
      { type: 'found', candidates: [npm('zod')] },
      { type: 'local_ok' },
      pushed,
      { type: 'ci_failed', url: 'u', log: 'red' },
      pushed,
      { type: 'ci_passed', url: 'c' },
    ]);
    expect(stateOf(s)).toBe('done');
    expect(s.context.held.map((h) => [h.candidate.name, h.check, h.url, h.log])).toEqual([['zod', 'ci', 'u', 'red']]);
    expect(s.context.passed).toEqual([]);
    expect(s.context.suspect).toBeNull();
  });

  test('CI red without any upgrade too: the base failed, nothing held, saying which job and its run', () => {
    const states: string[] = [];
    let s = run([{ type: 'found', candidates: [npm('zod'), npm('bullmq')] }, { type: 'local_ok' }, pushed]);
    for (const e of [
      { type: 'ci_failed', url: 'u1', log: 'CI run: u1\nfailed job: hub browser\nAbortError' },
      { type: 'push_failed', reason: 'denied', retryable: true, at: 1 },
      { type: 'retry_push' },
      { ...pushed, branch: 'deps/x-control' },
      { type: 'ci_failed', url: 'u2', log: 'CI run: u2\nfailed job: hub browser\nAbortError' },
    ] as RunEvent[]) {
      s = move(s, e);
      states.push(stateOf(s));
    }
    expect(states).toEqual(['controlling', 'control_push_failed', 'controlling', 'awaiting_control', 'base_failed']);
    expect(s.context.held).toEqual([]);
    expect(s.context.branch).toBe('');
    expect(s.context.error).toBe(
      'CI failed on agentlab itself, without any upgrade (hub browser): no upgrade is at fault, so nothing is held and all are tried again at the next run: u2',
    );
  });

  test('the control’s verdict is kept for the run: a base CI passed is never pushed alone again', () => {
    let s = run([
      { type: 'found', candidates: [npm('a'), npm('b'), npm('c')] },
      { type: 'local_ok' },
      pushed,
      { type: 'ci_failed', url: 'u0', log: 'red' },
      pushed,
      { type: 'ci_passed', url: 'c0' },
    ]);
    expect(s.context.green).toEqual(['']);
    // a fails alone on the bare base: held at once, no second control
    s = run([{ type: 'local_ok' }, pushed, { type: 'ci_failed', url: 'u1', log: '(fail) a' }], s);
    expect(stateOf(s)).toBe('checking');
    expect(s.context.held.map((h) => h.candidate.name)).toEqual(['a']);
    // b passes alone, c fails on top of it: b's set passed CI, so it is a known base
    s = run(
      [
        { type: 'local_ok' },
        pushed,
        { type: 'ci_passed', url: 'u2' },
        { type: 'local_ok' },
        pushed,
        { type: 'ci_failed', url: 'u3', log: '(fail) c' },
      ],
      s,
    );
    expect(stateOf(s)).toBe('accepting');
    expect(s.context.held.map((h) => [h.candidate.name, h.url])).toEqual([
      ['a', 'u1'],
      ['c', 'u3'],
    ]);
    expect(s.context.green).toEqual(['', 'npm:b@2.0.0']);
  });

  test('a push that fails waits and is tried again, a capped number of times, then the run fails', () => {
    let s = run([{ type: 'found', candidates: [npm('zod')] }, { type: 'local_ok' }]);
    for (let i = 1; i < MAX_PUSHES; i += 1) {
      s = move(s, { type: 'push_failed', reason: 'denied', retryable: true, at: 1000 });
      expect(stateOf(s)).toBe('push_failed');
      expect(s.context.retryAt).toBe(1000 + PUSH_RETRY_MS);
      s = move(s, { type: 'retry_push' });
    }
    s = move(s, { type: 'push_failed', reason: 'denied', retryable: true, at: 2000 });
    expect(stateOf(s)).toBe('failed');
    expect(s.context.error).toBe('could not push the branch for CI: denied');
    // one that can't push at all fails at once
    const none = run([
      { type: 'found', candidates: [npm('zod')] },
      { type: 'local_ok' },
      { type: 'push_failed', reason: 'no home', retryable: false, at: 1 },
    ]);
    expect(stateOf(none)).toBe('failed');
  });

  test('CI that never finishes ends the run in ci_timeout, saying why', () => {
    const s = run([
      { type: 'found', candidates: [npm('zod')] },
      { type: 'local_ok' },
      pushed,
      { type: 'ci_timeout', reason: 'CI on deps/x did not finish within 2 h' },
    ]);
    expect(stateOf(s)).toBe('ci_timeout');
    expect(s.context.error).toBe('CI on deps/x did not finish within 2 h');
  });

  test('a move the machine does not list throws; a saved run comes back where it was', () => {
    const s = run([{ type: 'found', candidates: [npm('zod')] }]);
    expect(() => move(s, { type: 'ci_passed', url: 'u' })).toThrow(
      'a dependency run in checking cannot take ci_passed',
    );
    expect(() => move(run([{ type: 'found', candidates: [] }]), { type: 'local_ok' })).toThrow();
    const waiting = run([{ type: 'local_ok' }, pushed], s);
    const back = restore(JSON.parse(JSON.stringify(save(waiting))) as ReturnType<typeof save>);
    expect(stateOf(back)).toBe('awaiting_ci');
    expect(back.context.sha).toBe('s1');
    expect(stateOf(move(back, { type: 'ci_passed', url: 'u' }))).toBe('accepting');
    expect(() => restore({ state: 'bisecting', context: waiting.context })).toThrow();
    // a restart while the control runs carries on waiting for it
    const control = run([{ type: 'ci_failed', url: 'u', log: 'red' }, pushed], waiting);
    const resumed = restore(JSON.parse(JSON.stringify(save(control))) as ReturnType<typeof save>);
    expect(stateOf(resumed)).toBe('awaiting_control');
    expect(resumed.context.suspect).toEqual({ url: 'u', log: 'red' });
    expect(stateOf(move(resumed, { type: 'ci_passed', url: 'c' }))).toBe('done');
  });
});

describe('CI on GitHub', () => {
  test('the repo from the checkout’s origin', () => {
    expect(githubRepo('https://github.com/acme/agentlab.git\n')).toBe('acme/agentlab');
    expect(githubRepo('git@github.com:acme/agentlab.git')).toBe('acme/agentlab');
    expect(githubRepo('https://gitlab.com/acme/agentlab.git')).toBeUndefined();
  });

  test('a set is committed signed on the release’s commit and pushed as its branch, with the home’s git and gh', async () => {
    const fake = fakeHost();
    const files = mkdtempSync(join(tmpdir(), 'tried-'));
    mkdirSync(join(files, 'apps', 'host'), { recursive: true });
    writeFileSync(join(files, 'package.json'), '{}');
    writeFileSync(join(files, 'apps', 'host', 'package.json'), '{}');
    const stdin: string[] = [];
    fake.answer = (cmd, opts) => {
      if (opts.stdin) stdin.push(opts.stdin);
      if (cmd[1] === 'hash-object') return { code: 0, out: 'b1\nb2' };
      if (cmd[1] === 'write-tree') return { code: 0, out: 't1' };
      if (cmd[1] === 'commit-tree') return { code: 0, out: 'c1\n' };
      return { code: 0, out: '' };
    };
    const ci = githubCi(fake.host, { repo: 'acme/agentlab', home: '/home/owner', gitDir: '/data/deps/git' });
    expect(await ci.push(files, 'base1', 'deps/2026-12-03-ab', 'build(deps): zod 4.7.0')).toEqual({
      ok: true,
      sha: 'c1',
    });
    const git = fake.calls.map((c) => c.cmd.slice(1).join(' '));
    expect(git).toEqual([
      'init --bare --quiet /data/deps/git',
      'fetch --quiet --depth=1 --no-tags https://github.com/acme/agentlab.git base1',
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
    // a home that can't sign never pushes
    fake.calls.length = 0;
    fake.answer = (cmd) =>
      cmd[1] === 'commit-tree' ? { code: 128, out: 'error: user.signingkey needs to be set' } : { code: 0, out: '' };
    const refused = await ci.push(files, 'base1', 'deps/x', 'm');
    expect(refused).toEqual({ ok: false, reason: 'git commit-tree: error: user.signingkey needs to be set' });
    expect(fake.calls.some((c) => c.cmd[1] === 'push')).toBe(false);
  });

  test('CI’s verdict: its CI workflow run on the commit; a red one says which job failed and its failed tests', async () => {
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
    expect(await ci.status('c1')).toEqual({ state: 'pending', url: '' });
    answers[list] = runs('in_progress', null);
    expect(await ci.status('c1')).toEqual({ state: 'pending', url: 'https://github.com/acme/agentlab/actions/runs/7' });
    answers[list] = runs('completed', 'success');
    expect(await ci.status('c1')).toEqual({ state: 'passed', url: 'https://github.com/acme/agentlab/actions/runs/7' });
    answers[list] = runs('completed', 'failure');
    answers['gh api repos/acme/agentlab/actions/runs/7/jobs?per_page=100'] = JSON.stringify({
      jobs: [
        { id: 70, name: 'check (types)', conclusion: 'success' },
        { id: 71, name: 'tests (apps/host)', conclusion: 'failure' },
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
      url: 'https://github.com/acme/agentlab/actions/runs/7',
      log: 'CI run: https://github.com/acme/agentlab/actions/runs/7\nfailed job: tests (apps/host)\n(fail) deps > holds [3ms]',
    });
  });

  test('a log with no failed test or error gives its last lines', () => {
    expect(whyFailed('2026-12-05T10:00:00Z one\n2026-12-05T10:00:01Z two\n')).toBe('one\ntwo');
  });
});
