// Pull requests that build on each other become one stack: real git repositories, a fake GitHub.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import {
  hookAnswer,
  hookOpened,
  PrStackFailed,
  PrStacksGithubClient,
  PrStacksService,
  prStacksLayer,
} from '#backend/src/features/pr-stacks/index.ts';
import type { Pull, Stack } from '#backend/src/features/pr-stacks/utils/shapes.ts';

let root = '';
let work = '';
let origin = '';

const git = (...args: string[]): string => {
  const ran = Bun.spawnSync(['git', '-C', work, ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  if (!ran.success) throw new Error(`git ${args.join(' ')}: ${ran.stderr.toString()}`);
  return ran.stdout.toString().trim();
};

// A commit of its own on `branch`, started from `from` when the branch is new; pushed. -> its sha
function commit(branch: string, from?: string): string {
  git('checkout', '-q', ...(from ? ['-B', branch, from] : [branch]));
  const name = `${branch.replaceAll('/', '-')}-${Bun.randomUUIDv7().slice(-12)}`;
  writeFileSync(join(work, name), name);
  git('add', name);
  git('commit', '-qm', name);
  git('push', '-qf', 'origin', branch);
  return git('rev-parse', 'HEAD');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pr-stacks-'));
  origin = join(root, 'origin.git');
  work = join(root, 'work');
  Bun.spawnSync(['git', 'init', '-q', '--bare', '-b', 'main', origin]);
  Bun.spawnSync(['git', 'init', '-q', '-b', 'main', work]);
  git('config', 'user.name', 'Sam');
  git('config', 'user.email', 'sam@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', `url.${origin}.insteadOf`, 'https://github.com/acme/api.git');
  git('remote', 'add', 'origin', 'https://github.com/acme/api.git');
  writeFileSync(join(work, 'readme'), 'api');
  git('add', 'readme');
  git('commit', '-qm', 'start');
  git('push', '-q', 'origin', 'main');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

class GitHub {
  pulls: Pull[] = [];
  closed: Pull[] = [];
  stacks: Stack[] = [];
  writes: string[] = [];
  stackFails?: PrStackFailed; // answer of every stack write
  lookupFails?: PrStackFailed;
  hang = false; // a stack write that never answers

  add(number: number, branch: string, base = 'main', login = 'sam', repo = 'acme/api'): Pull {
    const sha = git('rev-parse', branch);
    git('push', '-qf', 'origin', `${sha}:refs/pull/${number}/head`);
    const pull: Pull = {
      number,
      state: 'open',
      user: { login },
      head: { ref: branch, sha, repo: { full_name: repo } },
      base: { ref: base, sha: '', repo: { full_name: 'acme/api', default_branch: 'main' } },
    };
    this.pulls.push(pull);
    return pull;
  }

  stack(...numbers: number[]): void {
    this.stacks.push({ number: 100 + this.stacks.length, pull_requests: numbers.map((number) => ({ number })) });
  }

  of(number: number): Pull {
    const pull = this.pulls.find((p) => p.number === number);
    if (!pull) throw new Error(`no #${number}`);
    return pull;
  }

  layer() {
    const byNumber = (n: number) => this.of(n);
    const write = (line: string, apply: () => void) =>
      this.hang
        ? Effect.never
        : Effect.suspend(() => {
            if (this.stackFails) return Effect.fail(this.stackFails);
            this.writes.push(line);
            apply();
            return Effect.void;
          });
    return Layer.succeed(
      PrStacksGithubClient,
      PrStacksGithubClient.of({
        pull: (_, n) => Effect.sync(() => structuredClone(byNumber(n))),
        open: () => Effect.sync(() => structuredClone(this.pulls.filter((p) => p.state === 'open'))),
        closed: () => Effect.sync(() => this.closed),
        ofBranch: (_, branch) => Effect.sync(() => this.pulls.find((p) => p.head.ref === branch)),
        stackOf: (_, n) =>
          this.lookupFails
            ? Effect.fail(this.lookupFails)
            : Effect.sync(() => this.stacks.find((s) => s.pull_requests.some((p) => p.number === n))),
        retarget: (_, n, base) =>
          Effect.sync(() => {
            this.writes.push(`base #${n} ${base}`);
            byNumber(n).base.ref = base;
          }),
        createStack: (_, numbers) =>
          write(`create ${numbers.join(',')}`, () => {
            this.stack(...numbers);
          }),
        growStack: (_, stack, numbers) =>
          write(`add ${stack} ${numbers.join(',')}`, () => {
            for (const s of this.stacks.filter((one) => one.number === stack))
              s.pull_requests.push(...numbers.map((number) => ({ number })));
          }),
      }),
    );
  }
}

const after = (github: GitHub, number: number, workMs = 15_000) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(PrStacksService), (s) =>
      s.after({ dir: work, url: `https://github.com/acme/api/pull/${number}` }),
    ).pipe(Effect.provide(prStacksLayer(github.layer(), { workMs, undoMs: 1000 }))),
  );

describe('a pull request that builds on another', () => {
  test('opened against main, holding its parent: retargeted and stacked, then left alone', async () => {
    commit('fix/a', 'main');
    commit('fix/b', 'fix/a');
    const github = new GitHub();
    github.add(61, 'fix/a');
    github.add(62, 'fix/b');
    const note = await after(github, 62);
    expect(github.writes).toEqual(['base #62 fix/a', 'create 61,62']);
    expect(note).toContain('#62 builds on #61');
    expect(note).toContain('(#61 <- #62)');
    expect(note).toContain('gh stack merge 62 --yes');
    expect(note).not.toContain('rebase');
    github.writes = [];
    expect(await after(github, 62)).toBe('');
    expect(github.writes).toEqual([]);
  });

  test('its parent moved on since: still stacked, and told to rebase', async () => {
    commit('fix/a', 'main');
    commit('fix/b', 'fix/a');
    commit('fix/a');
    const github = new GitHub();
    github.add(61, 'fix/a');
    github.add(62, 'fix/b');
    const note = await after(github, 62);
    expect(github.writes).toEqual(['base #62 fix/a', 'create 61,62']);
    expect(note).toContain('gh stack checkout 62 && gh stack rebase');
  });

  test('the lower one opened last', async () => {
    commit('fix/a', 'main');
    commit('fix/b', 'fix/a');
    const github = new GitHub();
    github.add(62, 'fix/b');
    github.add(63, 'fix/a');
    expect(await after(github, 63)).toContain('#62 builds on #63');
    expect(github.writes).toEqual(['base #62 fix/a', 'create 63,62']);
  });

  test('three high: onto the stack below, or all three at once', async () => {
    commit('fix/a', 'main');
    commit('fix/b', 'fix/a');
    commit('fix/c', 'fix/b');
    const github = new GitHub();
    github.add(61, 'fix/a');
    github.add(62, 'fix/b', 'fix/a');
    github.add(63, 'fix/c');
    await after(github, 63);
    expect(github.writes).toEqual(['base #63 fix/b', 'create 61,62,63']);
    github.stacks = [];
    github.writes = [];
    github.stack(61, 62);
    expect(await after(github, 63)).toContain('(#61 <- #62 <- #63)');
    expect(github.writes).toEqual(['add 100 63']);
  });

  test('a parent that already has a child in its stack is not changed', async () => {
    commit('fix/a', 'main');
    commit('fix/b', 'fix/a');
    commit('fix/c', 'fix/a');
    const github = new GitHub();
    github.add(61, 'fix/a');
    github.add(62, 'fix/b', 'fix/a');
    github.add(63, 'fix/c');
    github.stack(61, 62);
    expect(await after(github, 63)).toContain('#61 already has #62 on top of it');
    expect(github.writes).toEqual([]);
  });

  test('siblings on one parent: the parent, not the sibling, even after the parent moved', async () => {
    commit('fix/a', 'main');
    commit('fix/b', 'fix/a');
    commit('fix/c', 'fix/a');
    const github = new GitHub();
    github.add(61, 'fix/a');
    github.add(62, 'fix/b', 'fix/a');
    github.add(63, 'fix/c');
    await after(github, 63);
    expect(github.writes).toEqual(['base #63 fix/a', 'create 61,63']);
    commit('fix/a');
    github.stacks = [];
    github.writes = [];
    git('push', '-qf', 'origin', 'fix/a:refs/pull/61/head');
    github.of(61).head.sha = git('rev-parse', 'fix/a');
    github.of(63).base.ref = 'main';
    await after(github, 63);
    expect(github.writes).toEqual(['base #63 fix/a', 'create 61,63']);
  });

  test('siblings of a parent that is merged or closed do not build on each other', async () => {
    commit('fix/a', 'main');
    commit('fix/b', 'fix/a');
    commit('fix/c', 'fix/a');
    const github = new GitHub();
    const parent = github.add(61, 'fix/a');
    github.add(62, 'fix/b');
    github.add(63, 'fix/c');
    parent.state = 'closed';
    github.closed = [parent];
    expect(await after(github, 63)).toBe('');
    expect(github.writes).toEqual([]);
  });

  test('two it could build on: nothing is changed, and it is told', async () => {
    commit('fix/a', 'main');
    commit('fix/b', 'fix/a');
    commit('fix/c', 'fix/a');
    const github = new GitHub();
    github.add(61, 'fix/b');
    github.add(62, 'fix/c');
    commit('fix/d', 'fix/a');
    github.add(63, 'fix/d');
    expect(await after(github, 63)).toContain('one of #61 and #62');
    expect(github.writes).toEqual([]);
  });

  test('pull requests into a release branch are not stacked for sharing its commits', async () => {
    commit('release/1', 'main');
    commit('fix/a', 'release/1');
    commit('fix/b', 'release/1');
    const github = new GitHub();
    github.add(61, 'fix/a', 'release/1');
    github.add(62, 'fix/b', 'release/1');
    expect(await after(github, 62)).toBe('');
    expect(github.writes).toEqual([]);
  });

  test('unrelated work, another author and a fork are left alone', async () => {
    commit('fix/a', 'main');
    commit('fix/b', 'main');
    commit('fix/c', 'fix/a');
    const github = new GitHub();
    github.add(61, 'fix/a', 'main', 'kim');
    github.add(62, 'fix/b');
    github.add(63, 'fix/c');
    expect(await after(github, 63)).toBe('');
    github.of(61).user = { login: 'sam' };
    github.of(63).head.repo = { full_name: 'sam/api' };
    expect(await after(github, 63)).toBe('');
    github.of(63).head.repo = { full_name: 'acme/api' };
    github.of(61).head.repo = { full_name: 'sam/api' };
    expect(await after(github, 63)).toBe('');
    expect(github.writes).toEqual([]);
  });
});

describe('when GitHub will not stack', () => {
  const pair = () => {
    commit('fix/a', 'main');
    commit('fix/b', 'fix/a');
    const github = new GitHub();
    github.add(61, 'fix/a');
    github.add(62, 'fix/b');
    return github;
  };

  test('stacks not enabled: nothing is written', async () => {
    const github = pair();
    github.lookupFails = new PrStackFailed({ why: 'Not Found', status: 404 });
    expect(await after(github, 62)).toContain('stacked pull requests are not enabled');
    expect(github.writes).toEqual([]);
  });

  test('a refused stack puts the base back', async () => {
    const github = pair();
    github.stackFails = new PrStackFailed({ why: 'Validation Failed.', status: 422 });
    const note = await after(github, 62);
    expect(note).toContain('merge #61 before #62');
    expect(note).toContain('Validation Failed');
    expect(github.writes).toEqual(['base #62 fix/a', 'base #62 main']);
    expect(github.of(62).base.ref).toBe('main');
  });

  test('a stack write that never answers: cut off and the base put back', async () => {
    const github = pair();
    github.hang = true;
    expect(await after(github, 62, 3000)).toContain('GitHub took too long');
    expect(github.writes).toEqual(['base #62 fix/a', 'base #62 main']);
  }, 20_000);
});

describe("T3's pull_request_create hook", () => {
  const result = { repository: 'acme/api', number: 62, url: 'https://github.com/acme/api/pull/62', created: true };
  const input = (response: unknown, toolInput: unknown = {}) =>
    JSON.stringify({ cwd: '/workspace/api', tool_input: toolInput, tool_response: response });

  test("finds the pull request in either product's result", () => {
    const want = { dir: '/workspace/api', url: result.url };
    expect(hookOpened(input([{ type: 'text', text: JSON.stringify(result) }]))).toEqual(want);
    expect(hookOpened(input({ content: [], structuredContent: result }))).toEqual(want);
    expect(hookOpened(input(JSON.stringify(result)))).toEqual(want);
  });

  test('nothing for a failed call, a call with stack: false or unreadable input', () => {
    expect(hookOpened(input([{ type: 'text', text: 'push failed' }]))).toBeUndefined();
    expect(hookOpened(input(result, { stack: false }))).toBeUndefined();
    expect(hookOpened('not json')).toBeUndefined();
  });

  test('answers with context for the model', () => {
    expect(JSON.parse(hookAnswer('note'))).toEqual({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'note' },
    });
  });
});
