// The image's agent-main-guard on real repositories: main checkouts of a workspace are read only to an agent.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const IMAGE = join(import.meta.dir, '..', '..', '..', '..', 'image');
const GUARD = join(IMAGE, 'agent-main-guard');
const GIT = Bun.which('git') ?? 'git';
const ENV = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };

let tmp = '';
let ws = ''; // the workspace
let repo = ''; // its main checkout
let home = '';

const env = () => ({ ...process.env, ...ENV, AGENT_WORKSPACE: ws, AGENT_REAL_GIT: GIT, HOME: home });

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync([GIT, ...args], { cwd, env: env(), stderr: 'pipe' });
  if (p.exitCode) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

function write(path: string, text = 'x'): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function commit(cwd: string, file: string): void {
  write(join(cwd, file), file);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', file);
}

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'guard-')));
  ws = join(tmp, 'workspace');
  repo = join(ws, 'shop');
  home = join(tmp, 'home');
  mkdirSync(join(home, '.config', 'agent'), { recursive: true });
  const upstream = join(tmp, 'upstream.git');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', upstream);
  mkdirSync(ws);
  git(ws, 'clone', '-q', upstream, repo);
  git(repo, 'checkout', '-q', '-b', 'main');
  write(join(repo, '.gitignore'), '.env\nnode_modules\nscratch/\n');
  commit(repo, 'app.ts');
  commit(repo, 'lib.ts');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  git(repo, 'branch', 'side');
  git(repo, 'push', '-q', 'origin', 'side:remote-only');
  write(join(repo, 'node_modules', 'dep', 'index.js'));
  git(repo, 'worktree', 'add', '-q', join(ws, 'worktrees', 'shop', 'wt'), '-b', 'wt');
  git(repo, 'worktree', 'add', '-q', join(repo, 'scratch', 'inner'), '-b', 'inner');
  git(tmp, 'clone', '-q', upstream, join(repo, 'scratch', 'clone'));
  git(ws, 'clone', '-q', upstream, join(ws, 'tools', 'nested'));
  git(tmp, 'clone', '-q', upstream, join(tmp, 'elsewhere'));
  git(ws, 'clone', '-q', upstream, join(ws, 'local'));
  git(join(ws, 'local'), 'remote', 'remove', 'origin');
  write(join(ws, 'notes', 'a.txt'));
  symlinkSync(join(repo, 'app.ts'), join(tmp, 'link.ts'));
  write(join(home, '.t3', 'userdata', 'settings.json'), JSON.stringify({ worktreesDirectory: join(ws, 'worktrees') }));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function hook(tool_input: Record<string, unknown>, cwd = repo) {
  const p = Bun.spawnSync(['bash', GUARD, 'hook'], {
    env: env(),
    stdin: Buffer.from(JSON.stringify({ cwd, tool_input })),
  });
  return { code: p.exitCode, said: p.stderr.toString() };
}

const edit = (path: string) => hook({ file_path: path });

describe('file edits', () => {
  test.each([
    ['a tracked file', () => join(repo, 'app.ts')],
    ['a new file git would not ignore', () => join(repo, 'src', 'new.ts')],
    ['a relative path', () => 'app.ts'],
    ['a symlink into a main checkout', () => join(tmp, 'link.ts')],
    ['a repository nested in the workspace', () => join(ws, 'tools', 'nested', 'app.ts')],
    ['a path that climbs out of an ignored folder', () => join(repo, 'node_modules', '..', 'app.ts')],
  ])('refused: %s', (_, path) => {
    const got = edit(path());
    expect(got.code).toBe(2);
    expect(got.said).toContain('git worktree add -b <branch>');
  });

  test.each([
    ['an ignored file', () => join(repo, '.env')],
    ['build output', () => join(repo, 'node_modules', 'dep', 'index.js')],
    ['the git folder', () => join(repo, '.git', 'info', 'exclude')],
    ['a linked worktree', () => join(ws, 'worktrees', 'shop', 'wt', 'app.ts')],
    ["a linked worktree inside the main checkout's folder", () => join(repo, 'scratch', 'inner', 'app.ts')],
    ['a clone inside an ignored folder', () => join(repo, 'scratch', 'clone', 'app.ts')],
    ['a repository outside the workspace', () => join(tmp, 'elsewhere', 'app.ts')],
    ['a repository without a remote', () => join(ws, 'local', 'app.ts')],
    ['a folder that is no repository', () => join(ws, 'notes', 'a.txt')],
    ['a new file outside any repository', () => join(tmp, 'new', 'file')],
  ])('allowed: %s', (_, path) => {
    expect(edit(path()).code).toBe(0);
  });

  test("Codex's patch is refused for any file of it in a main checkout", () => {
    const patch = (file: string) =>
      hook({ command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-x\n+y\n*** End Patch` }, repo);
    expect(patch('app.ts').code).toBe(2);
    expect(patch('.env').code).toBe(0);
    expect(hook({ command: `*** Begin Patch\n*** Add File: ${join(repo, 'n.ts')}\n+1\n` }, tmp).code).toBe(2);
    expect(hook({ command: 'ls' }).code).toBe(0);
  });

  test('input it cannot read is allowed, and so is everything while the switch is off', () => {
    const p = Bun.spawnSync(['bash', GUARD, 'hook'], { env: env(), stdin: Buffer.from('not json') });
    expect(p.exitCode).toBe(0);
    const settings = join(home, '.config', 'agent', 'settings.json');
    writeFileSync(settings, '{ "protect_main": false }');
    expect(edit(join(repo, 'app.ts')).code).toBe(0);
    writeFileSync(settings, '{}');
    expect(edit(join(repo, 'app.ts')).code).toBe(2);
  });
});

test('a repository without a remote may be committed to', () => {
  expect(asked(['commit', '-m', 'x'], join(ws, 'local')).code).toBe(0);
});

// Asked the way the git shim asks, in `cwd`.
function asked(args: string[], cwd = repo) {
  const p = Bun.spawnSync(['bash', GUARD, 'git', ...args], { cwd, env: env() });
  return { code: p.exitCode, said: p.stderr.toString() };
}

describe('git', () => {
  test.each([
    'checkout side',
    'checkout -b topic',
    'checkout -q -B topic origin/main',
    'checkout --detach',
    'checkout HEAD~1',
    'checkout origin/main',
    'checkout remote-only',
    'switch side',
    'switch -c topic',
    'switch --create=topic',
    'switch --detach origin/main',
    'commit -m x',
    'commit --amend --no-edit',
    'merge side',
    'merge --ff-only side',
    'pull',
    'pull --rebase',
    'rebase origin/main',
    'cherry-pick HEAD~1',
    'revert HEAD',
    'am x.patch',
    'reset --hard HEAD~1',
    'reset HEAD~1',
    'stash branch topic',
  ])('refused: git %s', (line) => {
    const got = asked(line.split(' '));
    expect(got.code).toBe(3);
    expect(got.said).toContain('main copy');
  });

  test.each([
    'checkout main',
    'checkout -q main',
    'checkout -B main origin/main',
    'checkout .',
    'checkout app.ts',
    'checkout -- app.ts',
    'checkout HEAD~1 -- app.ts',
    'checkout side app.ts',
    'checkout -p side',
    'checkout HEAD',
    'switch main',
    'switch nowhere',
    'merge --ff-only origin/main',
    'merge --abort',
    'pull --ff-only',
    'pull --ff-only origin main',
    'rebase --continue',
    'commit --dry-run',
    'commit --help',
    'reset',
    'reset --hard',
    'reset HEAD app.ts',
    'reset HEAD~1 -- app.ts',
    'stash push -u',
    'stash pop',
  ])('allowed: git %s', (line) => {
    expect(asked(line.split(' ')).code).toBe(0);
  });

  test('switching back is judged by where it goes', () => {
    git(repo, 'checkout', '-q', 'side');
    expect(asked(['checkout', '-']).code).toBe(0); // back to main
    expect(asked(['switch', '-']).code).toBe(0);
    expect(asked(['checkout', 'side']).code).toBe(0); // where it already is
    git(repo, 'checkout', '-q', 'main');
    expect(asked(['checkout', '-']).code).toBe(3);
  });

  test('anywhere but a main checkout of the workspace, everything is allowed', () => {
    for (const cwd of [join(ws, 'worktrees', 'shop', 'wt'), join(tmp, 'elsewhere'), join(ws, 'notes'), tmp]) {
      expect(asked(['commit', '-m', 'x'], cwd).code).toBe(0);
      expect(asked(['checkout', '-b', 'topic'], cwd).code).toBe(0);
    }
  });

  test('an operation under way can be finished', () => {
    appendFileSync(join(repo, '.git', 'MERGE_HEAD'), `${git(repo, 'rev-parse', 'HEAD')}\n`);
    expect(asked(['commit', '-m', 'merged']).code).toBe(0);
    rmSync(join(repo, '.git', 'MERGE_HEAD'));
  });

  test('with uncommitted changes, the refusal says how to take them along, and those commands work', () => {
    write(join(repo, 'app.ts'), 'changed');
    write(join(repo, 'fresh.ts'), 'fresh');
    const said = asked(['commit', '-am', 'x']).said;
    const wt = join(ws, 'worktrees', 'shop', 'moved');
    const lines = said
      .split('\n')
      .filter((l) => l.startsWith('  '))
      .join('\n')
      .replaceAll('<name>', 'moved')
      .replaceAll('<branch>', 'moved-work');
    const p = Bun.spawnSync(['bash', '-euc', lines], { env: env() });
    expect(p.exitCode).toBe(0);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(git(wt, 'diff', '--name-only')).toBe('app.ts');
    expect(git(wt, 'ls-files', '--others', '--exclude-standard')).toBe('fresh.ts');
  });

  describe('git worktree add', () => {
    const trees = () => join(ws, 'worktrees', 'shop');

    test.each([
      ['in the worktrees folder', () => [join(trees(), 'a'), 'side']],
      ["in agentlab's own kit data", () => ['--detach', join(home, '.agentlab', 'qa', 'checkout')]],
    ])('allowed %s', (_, args) => {
      expect(asked(['worktree', 'add', ...args()]).code).toBe(0);
    });

    test.each([
      ['a work folder of the home', () => join(home, 'work', 'task', 'base')],
      ['beside the main checkout', () => join(ws, 'base')],
      ['inside the main checkout', () => join(repo, 'scratch', 'base')],
      ['a folder that climbs out of the worktrees folder', () => join(ws, 'worktrees', '..', 'base')],
    ])('refused: %s, with the same command and the right path', (_, path) => {
      for (const cwd of [repo, join(ws, 'worktrees', 'shop', 'wt')]) {
        const got = asked(['worktree', 'add', '-b', 'topic', path(), 'origin/main'], cwd);
        expect(got.code).toBe(3);
        expect(got.said).toContain(`worktree add -b topic ${join(trees(), 'base')} origin/main`);
      }
    });

    test("another repository's, listing and removing are left alone; the switch doesn't turn the rule off", () => {
      expect(asked(['worktree', 'add', join(tmp, 'w')], join(tmp, 'elsewhere')).code).toBe(0);
      expect(asked(['worktree', 'list']).code).toBe(0);
      const settings = join(home, '.config', 'agent', 'settings.json');
      writeFileSync(settings, '{"protect_main":false}');
      expect(asked(['worktree', 'add', join(tmp, 'w')]).code).toBe(3);
      writeFileSync(settings, '{}');
    });

    test('a chosen or unset worktreesDirectory decides the folder', () => {
      const t3 = join(home, '.t3', 'userdata', 'settings.json');
      const chosen = readFileSync(t3, 'utf8');
      writeFileSync(t3, JSON.stringify({ worktreesDirectory: '~/trees' }));
      expect(asked(['worktree', 'add', join(home, 'trees', 'shop', 'a')]).code).toBe(0);
      expect(asked(['worktree', 'add', join(trees(), 'a')]).said).toContain(join(home, 'trees', 'shop', 'a'));
      writeFileSync(t3, '{}');
      expect(asked(['worktree', 'add', join(home, '.t3', 'worktrees', 'shop', 'a')]).code).toBe(0);
      writeFileSync(t3, chosen);
    });
  });

  test("a finished review's release takes the worktrees its chats made by hand, wherever they are, and no others", () => {
    const at = (name: string) => join(home, 'work', name);
    const made = { mine: 'chat-1', theirs: 'chat-2', kit: 'chat-1' };
    for (const [name, chat] of Object.entries(made)) {
      const path = name === 'kit' ? join(home, '.agentlab', 'qa', 'kit') : at(name);
      git(repo, 'worktree', 'add', '-q', '--detach', path);
      writeFileSync(join(git(path, 'rev-parse', '--absolute-git-dir'), 'agentlab-chat'), chat);
    }
    const p = Bun.spawnSync(['bash', join(IMAGE, 'agent-worktree-remove')], {
      env: { ...env(), DISCARD: '1', DRY: '', MADE_BY: 'chat-1\nchat-3', REPOS: ws },
      stdin: Buffer.from(''),
    });
    expect(p.stdout.toString()).toContain('removed 1 worktrees:');
    expect(existsSync(at('mine'))).toBe(false);
    expect(existsSync(at('theirs'))).toBe(true);
    expect(existsSync(join(home, '.agentlab', 'qa', 'kit'))).toBe(true);
  });

  test("the shim asks for an agent's own shell only, past -C and -c", () => {
    const shim = (args: string[], more: Record<string, string> = {}) =>
      Bun.spawnSync(['bash', join(IMAGE, 'agent-git'), ...args], {
        cwd: tmp,
        env: { ...env(), AGENT_MAIN_GUARD: GUARD, AGENT_TOOL_SHELL: '', AGENT_GIT_SHELL: '', ...more },
      }).exitCode;
    const args = ['-C', repo, '-c', 'a.b=c', 'checkout', '-q', 'side'];
    expect(shim(args, { AGENT_TOOL_SHELL: '1' })).toBe(1);
    expect(shim(args, { AGENT_GIT_SHELL: '1' })).toBe(1);
    expect(shim(args, { AGENT_GIT_SHELL: '1', GIT_EXEC_PATH: '/usr/lib/git-core' })).toBe(0); // a hook's git
    git(repo, 'checkout', '-q', 'main');
    expect(shim(args)).toBe(0); // T3, a person's terminal
    git(repo, 'checkout', '-q', 'main');
  });
});
