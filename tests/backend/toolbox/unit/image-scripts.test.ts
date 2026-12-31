// The image's shell scripts that stay shell (tools.sh, the Docker engine wrappers, the T3 threads hook, the emulator's
// non-dumpable preload), tested as the Python suite did.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const IMAGE = join(import.meta.dir, '..', '..', '..', '..', 'image');
const TOOLS = join(IMAGE, 'tools.sh');
const PATH = process.env['PATH'] ?? '/usr/bin:/bin';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'image-scripts-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Ran {
  code: number;
  signal: string | null;
  stdout: string;
  stderr: string;
}

function run(cmd: string[], env: Record<string, string>, input?: string): Ran {
  const stdin = input === undefined ? 'ignore' : Buffer.from(input);
  const p = Bun.spawnSync(cmd, { env, cwd: dir, stdin, timeout: 30_000 }); // a core would land in the test folder
  return {
    code: p.success ? 0 : p.exitCode || 1,
    signal: p.signalCode ? String(p.signalCode) : null,
    stdout: p.stdout.toString(),
    stderr: p.stderr.toString(),
  };
}

function executable(path: string, body = '#!/bin/sh\n'): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

// tools.sh, sourced in bash with `sleep` a no-op and HOME in the test folder.
function tools(body: string, env: Record<string, string> = {}): Ran {
  return run(['bash', '-c', `source "${TOOLS}"; sleep() { :; }; ${body}`], { PATH, HOME: dir, ...env });
}

// A fake `ip` reporting each round's addresses in turn (the last one repeats) -> the environment that uses it.
function addresses(...rounds: string[][]): Record<string, string> {
  rounds.forEach((addrs, i) => {
    writeFileSync(
      join(dir, `round${i}`),
      addrs.map((a, n) => `2: eth${n} inet ${a}/24 brd x scope global eth${n}\n`).join(''),
    );
  });
  executable(
    join(dir, 'bin', 'ip'),
    '#!/bin/bash\n' +
      `n=$(cat ${dir}/count 2>/dev/null || echo 0); echo $((n + 1)) > ${dir}/count\n` +
      `f=${dir}/round$n; [ -f "$f" ] || f=${dir}/round${rounds.length - 1}; cat "$f"\n`,
  );
  return { PATH: `${join(dir, 'bin')}:${PATH}` };
}

test('no wait outside Coolify', () => {
  expect(tools('wait_for_final_network; echo done', { AGENTLAB_WAIT_NETWORK: '' }).stdout.trim()).toBe('done');
});

test('starts at once when already on its own network', () => {
  const out = tools('wait_for_final_network; echo done', {
    ...addresses(['10.207.1.2']),
    AGENTLAB_WAIT_NETWORK: '10.207.1.2',
  });
  expect(out.stdout.trim()).toBe('done');
  expect(out.stdout).not.toContain('waiting');
});

test("waits until Coolify's network is gone", () => {
  const env = addresses(['10.0.5.3', '10.207.1.2'], ['10.0.5.3', '10.207.1.2'], ['10.207.1.2']);
  const out = tools('wait_for_final_network; echo done', { ...env, AGENTLAB_WAIT_NETWORK: '10.207.1.2' });
  expect(out.stdout).toContain('waiting until this container is on its own network only');
  expect(out.stdout).toContain('network settled after 4s');
  expect(out.stdout.trim().endsWith('done')).toBe(true);
});

test('gives up waiting after the limit', () => {
  const env = addresses(['10.0.5.3', '10.207.1.2']);
  const out = tools('wait_for_final_network; echo done', {
    ...env,
    AGENTLAB_WAIT_NETWORK: '10.207.1.2',
    NETWORK_WAIT_S: '6',
  });
  expect(out.stdout).toContain('starting anyway');
  expect(out.stdout.trim().endsWith('done')).toBe(true);
});

test('curl never waits on a dead connection', () => {
  tools('write_curlrc');
  const rc = readFileSync(join(dir, '.cache', 'agentlab', 'curl', '.curlrc'), 'utf8').split('\n');
  for (const line of ['connect-timeout = 20', 'retry = 5', 'retry-all-errors', 'speed-limit = 1024', 'speed-time = 60'])
    expect(rc).toContain(line);
});

test('attempt retries, then succeeds', () => {
  const counter = join(dir, 'tries');
  const cmd = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n + 1)) > ${counter}; [ "$n" -ge 2 ]`;
  const out = tools(`attempt demo 5 bash -c '${cmd}' && echo ok`);
  expect(out.stdout.trim().endsWith('ok')).toBe(true);
  expect(out.stdout.match(/demo: attempt \d failed/g)?.length).toBe(2);
});

test('attempt cuts off a stall and says so', () => {
  const out = tools('attempt stall 1 bash -c "exec /bin/sleep 30" || echo gave-up');
  expect(out.stdout.trim().endsWith('gave-up')).toBe(true);
  expect(out.stdout.split('stalled past its time limit').length - 1).toBe(3);
}, 30_000);

test('gh stack is laid out as gh writes an extension, over an install made by hand, only with its checksum', () => {
  const ext = join(dir, '.local', 'share', 'gh', 'extensions', 'gh-stack');
  executable(join(ext, 'gh-stack'), 'old');
  writeFileSync(join(ext, 'manifest.yml'), 'tag: v0.2.1\nispinned: true\n');
  // curl writes the "release" into the file it was asked for
  executable(join(dir, 'bin', 'curl'), '#!/bin/bash\nwhile [ "$1" != -o ]; do shift; done\nprintf new >"$2"\n');
  const env = { PATH: `${join(dir, 'bin')}:${PATH}` };
  const sum = new Bun.CryptoHasher('sha256').update('new').digest('hex');

  expect(tools('install_gh_stack 0.3.0 badsum', env).code).not.toBe(0);
  expect(readFileSync(join(ext, 'gh-stack'), 'utf8')).toBe('old');
  expect(tools(`install_gh_stack 0.3.0 ${sum}`, env).code).toBe(0);
  expect(readFileSync(join(ext, 'gh-stack'), 'utf8')).toBe('new');
  expect(Bun.YAML.parse(readFileSync(join(ext, 'manifest.yml'), 'utf8'))).toEqual({
    owner: 'github',
    name: 'gh-stack',
    host: 'github.com',
    tag: 'v0.3.0',
    ispinned: false,
    path: join(ext, 'gh-stack'),
  });
});

test('a fresh home takes the latest gh stack, checked against the checksum GitHub lists', () => {
  const sum = new Bun.CryptoHasher('sha256').update('new').digest('hex');
  const release = JSON.stringify({ tag_name: 'v0.3.0', assets: [{ name: 'linux-amd64', digest: `sha256:${sum}` }] });
  writeFileSync(join(dir, 'release.json'), release);
  executable(
    join(dir, 'bin', 'curl'),
    `#!/bin/bash\nwhile [ "$1" != -o ]; do shift; done\ncase "$3" in *api.github.com*) cp ${dir}/release.json "$2" ;; *) printf new >"$2" ;; esac\n`,
  );
  executable(join(dir, 'bin', 'uname'), '#!/bin/sh\necho x86_64\n');
  expect(tools('install_gh_stack', { PATH: `${join(dir, 'bin')}:${PATH}` }).code).toBe(0);
  const ext = join(dir, '.local', 'share', 'gh', 'extensions', 'gh-stack');
  expect(readFileSync(join(ext, 'manifest.yml'), 'utf8')).toContain('tag: v0.3.0');
});

test('every installer goes through attempt', () => {
  const text = readFileSync(TOOLS, 'utf8');
  for (const name of [
    'Claude Code install',
    'Bun install',
    'bun ${1}',
    'bun add ${1}',
    'T3 Code install',
    'herdr install',
    'herdr download',
    'gh-stack download',
  ])
    expect(text).toContain(`attempt "${name}"`);
  for (const line of text.split('\n')) {
    if (/curl .*\| *(ba)?sh/.test(line) && !line.includes('NONINTERACTIVE')) expect(line).toContain('set -o pipefail');
  }
});

test('the entrypoint waits for the network before installing', () => {
  const text = readFileSync(join(IMAGE, 'entrypoint.sh'), 'utf8');
  expect(text.indexOf('wait_for_final_network')).toBeLessThan(text.indexOf('install_missing_tools\n'));
});

const INSTALLED = ['claude', 't3', 'herdr'];
const BUN_COMMANDS = ['codex', 'playwright-mcp', 'mcp-remote', 'eas', 'teamclaude'];

// install_missing_tools with Bun and these commands in ~/.bun/bin -> what it asked Bun to do.
function bunCalls(commands: readonly string[]): string[] {
  for (const name of INSTALLED) executable(join(dir, 'bin', name));
  executable(join(dir, '.local', 'share', 'gh', 'extensions', 'gh-stack', 'gh-stack'));
  executable(join(dir, '.bun', 'bin', 'bun'), `#!/bin/sh\necho "$*" >> ${dir}/bun-calls\n`);
  for (const name of commands) executable(join(dir, '.bun', 'bin', name));
  mkdirSync(join(dir, 'logs'));
  tools('install_missing_tools', { PATH: `${join(dir, 'bin')}:/usr/bin:/bin` });
  const calls = join(dir, 'bun-calls');
  return existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : [];
}

test('a start with every tool installs nothing', () => {
  expect(bunCalls(BUN_COMMANDS)).toEqual([]);
});

test('a missing tool installs the Bun tools and trusts their scripts', () => {
  const calls = bunCalls(BUN_COMMANDS.slice(0, -1));
  expect(calls[0]?.startsWith('add -g @openai/codex@latest ')).toBe(true);
  expect(calls[0]).toContain('@karpeleslab/teamclaude@latest');
  expect(calls[1]).toBe('pm -g trust --all');
});

test('a retired Bun tool is removed from a home that has it', () => {
  expect(bunCalls([...BUN_COMMANDS, 'cyrus'])).toEqual(['remove -g cyrus-ai']);
});

test('old npm copies go once the Bun ones are in', () => {
  const npm = join(dir, '.npm-global');
  for (const pkg of ['@openai/codex', 'mcp-remote', 'left-pad'])
    mkdirSync(join(npm, 'lib', 'node_modules', pkg), { recursive: true });
  mkdirSync(join(npm, 'bin'));
  for (const cmd of ['codex', 'mcp-remote', 'left-pad']) symlinkSync('/dev/null', join(npm, 'bin', cmd));
  bunCalls(BUN_COMMANDS);
  expect(readdirSync(join(npm, 'bin')).toSorted()).toEqual(['left-pad']); // the agent's own stays
  expect(existsSync(join(npm, 'lib', 'node_modules', '@openai', 'codex'))).toBe(false);
  expect(existsSync(join(npm, 'lib', 'node_modules', 'left-pad'))).toBe(true);
});

test('old npm copies stay while a Bun tool is missing', () => {
  mkdirSync(join(dir, '.npm-global', 'bin'), { recursive: true });
  symlinkSync('/dev/null', join(dir, '.npm-global', 'bin', 'codex'));
  bunCalls([]); // the fake Bun installs nothing
  expect(readdirSync(join(dir, '.npm-global', 'bin'))).toEqual(['codex']);
});

// agent-dockerd with stand-ins for sudo and the rootless script -> the command it ran.
function engine(isolation: string): string {
  for (const name of ['sudo', 'dockerd-rootless.sh']) executable(join(dir, name), `#!/bin/sh\necho "${name} $*"\n`);
  const out = run(['bash', join(IMAGE, 'agent-dockerd')], { PATH: `${dir}:${PATH}`, AGENTLAB_ISOLATION: isolation });
  expect(out.code).toBe(0);
  return out.stdout.trim();
}

test('Sysbox runs the root engine through sudo', () => {
  expect(engine('sysbox')).toBe('sudo -n /usr/local/sbin/agent-dockerd-root');
});

test.each(['unconfined', ''])('otherwise rootless (%p)', (isolation) => {
  expect(engine(isolation)).toBe('dockerd-rootless.sh -H unix:///run/user/1000/dockerd.sock');
});

test('the root engine refuses outside a user namespace', () => {
  if (readFileSync('/proc/self/uid_map', 'utf8').trim().split(/\s+/).join(' ') !== '0 0 4294967295') return; // in one
  const out = run(['bash', join(IMAGE, 'agent-dockerd-root')], { PATH });
  expect(out.code).toBe(1);
  expect(out.stderr).toContain('not in a user namespace');
});

test("the root engine's socket is for group docker only", () => {
  expect(readFileSync(join(IMAGE, 'agent-dockerd-root'), 'utf8')).toContain(
    'exec /usr/bin/dockerd -H unix:///run/user/1000/dockerd.sock --group docker',
  );
});

test('sudo allows exactly one command', () => {
  const dockerfile = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  const rules = [...dockerfile.matchAll(/echo '(agent [^']*)' > \/etc\/sudoers\.d\//g)].map((m) => m[1]);
  expect(rules).toEqual(['agent ALL=(root) NOPASSWD: /usr/local/sbin/agent-dockerd-root ""']); // "": no arguments
  expect(dockerfile).toContain('usermod -aG docker agent');
  expect(dockerfile).toContain('COPY --chmod=755 image/agent-dockerd-root /usr/local/sbin/');
});

test("Chrome's program is installed as chrome-bin with the wrapper in its place, never moved in a later layer", () => {
  const dockerfile = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  const divert = dockerfile.indexOf('--divert /opt/google/chrome/chrome-bin --add /opt/google/chrome/chrome');
  expect(divert).toBeGreaterThan(0);
  expect(divert).toBeLessThan(dockerfile.indexOf('google-chrome-stable'));
  expect(dockerfile).toContain('COPY --chmod=755 image/chrome-gpu /opt/google/chrome/chrome\n');
  expect(dockerfile).not.toMatch(/mv \/opt\/google/);
});

test('supervisord starts the engine through the wrapper', () => {
  const conf = readFileSync(join(IMAGE, 'supervisord.conf'), 'utf8');
  const section = conf.split('[program:dockerd]')[1]?.split('[program:')[0] ?? '';
  expect(section).toContain('command=/usr/local/bin/agent-job-cores nice -n 19 /usr/local/bin/agent-dockerd');
  expect(section).toContain('autostart=false');
});

test('jobs supervisord runs give way to T3, which runs above everything a chat starts', () => {
  const conf = readFileSync(join(IMAGE, 'supervisord.conf'), 'utf8');
  const niced = (program: string): string | undefined =>
    conf
      .split(`[program:${program}]`)[1]
      ?.split('[program:')[0]
      ?.match(/^command=(?:\/usr\/local\/bin\/agent-job-cores )?nice -n (\d+) /m)?.[1];
  expect(['t3', 'terminal', 'herdr', 'dockerd', 'android'].map(niced)).toEqual([undefined, '10', '10', '19', '19']);
  expect(conf.match(/^command=\/usr\/local\/bin\/agent-job-cores /gm)).toHaveLength(2); // the jobs, never T3
});

// image/agent-job-cores over a pid 1 allowed `allowed` and a cpu.max
function jobCores(allowed: string, max: string, id: string, ...argv: string[]): string {
  mkdirSync(join(dir, 'proc', '1'), { recursive: true });
  writeFileSync(join(dir, 'proc', '1', 'status'), `Name:\tinit\nCpus_allowed_list:\t${allowed}\n`);
  writeFileSync(join(dir, 'cpu.max'), `${max}\n`);
  executable(join(dir, 'bin', 'taskset'), '#!/bin/sh\necho "taskset $2"\n');
  const env = { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, AGENT_PROC: join(dir, 'proc'), AGENT_CGROUP: dir };
  return run(['bash', join(IMAGE, 'agent-job-cores'), ...argv], { ...env, AGENT_ID: id }).stdout;
}

test('jobs get one core fewer than the container may use, a set of their own per agent', () => {
  expect(jobCores('0-5', '500000 100000', 'sara', '--count')).toBe('4\n');
  expect(jobCores('0-5', 'max 100000', 'sara', '--count')).toBe('5\n');
  expect(jobCores('0,2,4,6', '800000 100000', 'sara', '--count')).toBe('3\n');
  // inside the pool's CPU set, a cap as big as the set still keeps one of its cores free
  expect(jobCores('0-4', '500000 100000', 'sara', '--count')).toBe('4\n');
  // the same after a restart, another for another agent; taskset's own line is hidden
  const show = ['bash', '-c', `. "${join(IMAGE, 'agent-job-cores')}" && job_core_list && echo "$JOB_CORES"`];
  const of = (id: string): string =>
    run(show, {
      PATH: `${join(dir, 'bin')}:/usr/bin:/bin`,
      AGENT_PROC: join(dir, 'proc'),
      AGENT_CGROUP: dir,
      AGENT_ID: id,
    }).stdout;
  jobCores('0-5', '500000 100000', 'sara', '--count');
  expect(of('sara')).toBe(of('sara'));
  expect(of('sara').trim().split(',')).toHaveLength(4);
  expect(of('sara')).not.toBe(of('idris'));
  expect(jobCores('0-5', '500000 100000', 'sara', 'echo', 'ran')).toBe('ran\n');
});

test('with fewer than four cores jobs are left where they are', () => {
  for (const [allowed, max] of [
    ['3', 'max 100000'],
    ['0-5', '150000 100000'],
    ['0-5', '399000 100000'],
    ['0-2', 'max 100000'],
  ] as const) {
    expect(jobCores(allowed, max, 'sara', '--count')).toBe('');
    expect(jobCores(allowed, max, 'sara', 'echo', 'ran')).toBe('ran\n');
  }
});

test("everything a chat's tool commands start runs at nice 19, and no other shell is touched", () => {
  const env = { PATH: '/usr/bin:/bin', HOME: dir, BASH_ENV: join(IMAGE, 'load-env.sh') };
  const tool = { ...env, AGENT_TOOL_SHELL: '1' };
  const own = run(['nice'], env).stdout; // whatever the tests run at
  expect(run(['bash', '-c', 'nice'], env).stdout).toBe(own);
  expect(run(['bash', '-c', 'nice; sh -c nice & wait; bash -c nice'], tool).stdout).toBe('19\n19\n19\n');
  // as Claude Code does it: the variable and the file come inside the shell that runs the command
  expect(
    run(['bash', '-c', `export AGENT_TOOL_SHELL=1; . "${join(IMAGE, 'load-env.sh')}"; sh -c nice`], env).stdout,
  ).toBe('19\n');
  // once per process tree: a shell below one that did it forks nothing for this
  executable(join(dir, 'bin', 'renice'), '#!/bin/sh\necho again\n');
  const niced = { ...tool, AGENT_NICED: '1', PATH: `${join(dir, 'bin')}:/usr/bin:/bin` };
  expect(run(['bash', '-c', 'true'], niced).stdout).toBe('');
});

test("a review's tool commands run at nice 14, ahead of other chats' and behind T3", () => {
  executable(join(dir, 'bin', 'in-review'), '#!/bin/sh\n[ "$1" = mine ]\n');
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: dir,
    BASH_ENV: join(IMAGE, 'load-env.sh'),
    AGENT_TOOL_SHELL: '1',
    AGENT_IN_REVIEW: join(dir, 'bin', 'in-review'),
  };
  const told = 'nice; sh -c \'echo "${AGENT_REVIEW:-no} $AGENT_JOB_NICE"\'';
  expect(run(['bash', '-c', told], { ...env, T3CODE_THREAD_ID: 'mine' }).stdout).toBe('14\n1 14\n');
  expect(run(['bash', '-c', told], { ...env, T3CODE_THREAD_ID: 'other' }).stdout).toBe('19\nno 19\n');
});

test('whether a chat is a review’s is asked of the Accounts app once, and not kept when it does not say', async () => {
  let asked = 0;
  let down = true;
  using server = Bun.serve({
    port: 0,
    fetch: (request) => {
      asked++;
      const thread = new URL(request.url).searchParams.get('thread');
      if (down || request.headers.get('x-accounts-key') !== 'x'.repeat(12)) return new Response('', { status: 503 });
      return Response.json({ review: thread === 'thread:a%3Ab' });
    },
  });
  mkdirSync(join(dir, '.config', 'agent'), { recursive: true });
  writeFileSync(join(dir, '.config', 'agent', 'accounts-key'), `${'x'.repeat(12)}\n`);
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: dir,
    AGENT_REVIEW_CACHE: join(dir, 'cache'),
    AGENT_ACCOUNTS_URL: `http://127.0.0.1:${server.port}`,
  };
  const ask = async (thread: string): Promise<number> =>
    Bun.spawn([join(IMAGE, 'agent-in-review'), thread], { env }).exited;
  expect(await ask('thread:a%3Ab')).toBe(1);
  down = false;
  expect(await ask('thread:a%3Ab')).toBe(0);
  expect(await ask('thread:a%3Ab')).toBe(0);
  expect(await ask('other')).toBe(1);
  expect(await ask('other')).toBe(1);
  expect(asked).toBe(3);
});

// The programs whose children are the people's own work (T3's turns, the shells), which a restart of the program leaves be.
const KEEPS_CHILDREN = new Set(['t3', 'terminal', 'herdr']);

test('every supervisord program that starts children stops them with itself, so a stop never waits on a stray', () => {
  const conf = readFileSync(join(IMAGE, 'supervisord.conf'), 'utf8');
  const sections = conf.split(/^\[program:/m).slice(1);
  const names = sections.map((s) => s.slice(0, s.indexOf(']')));
  expect(names).toContain('agent-worker');
  const loose = sections
    .filter((s) => !KEEPS_CHILDREN.has(s.slice(0, s.indexOf(']'))))
    .filter((s) => !/^stopasgroup=true$/m.test(s) || !/^killasgroup=true$/m.test(s))
    .map((s) => s.slice(0, s.indexOf(']')));
  // single processes with no children of their own: the display, the VNC server, noVNC's proxy and the queue
  expect(loose).toEqual(['xvfb', 'vnc', 'novnc', 'queue']);
});

test('the engine scripts are bash', () => {
  for (const name of ['agent-dockerd', 'agent-dockerd-root'])
    expect(readFileSync(join(IMAGE, name), 'utf8').split('\n')[0]).toBe('#!/bin/bash');
});

function hook(env: Record<string, string>, tool = 'Agent'): Ran {
  return run(['sh', join(IMAGE, 'use-t3-threads')], { PATH, ...env }, JSON.stringify({ tool_name: tool }));
}

interface Managed {
  permissions: { deny: string[] };
  hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
}

const managed = (): Managed => JSON.parse(readFileSync(join(IMAGE, 'claude-managed-settings.json'), 'utf8')) as Managed;

const CLAUDE_TOOLS = ['Agent', 'Task', 'TeamCreate'];
const CODEX_TOOLS = ['spawn_agent', 'spawn_agents_on_csv', 'send_input', 'resume_agent', 'wait_agent', 'close_agent'];

test('in a T3 chat a built-in subagent is turned into a T3 child thread', () => {
  const out = hook({ T3CODE_THREAD_ID: 'mcp:abc' });
  expect(out.code).toBe(2); // blocks the call; stderr goes back to the model
  expect(out.stderr).toContain('mcp__t3-code__delegate_task');
  expect(out.stderr).not.toContain('t3 thread start');
});

test('outside T3 a built-in subagent is blocked too, and the message gives the shell command', () => {
  const out = hook({});
  expect(out.code).toBe(2);
  expect(out.stderr).toContain('t3 thread start . "<the same instructions>" --wait');
  expect(out.stderr).toContain('--worktree <base-branch> --branch <name>');
  expect(out.stderr).not.toContain('delegate_task');
});

test('every tool the managed settings and the Codex requirements match is blocked, in and out of T3', () => {
  const claude = new RegExp(managed().hooks.PreToolUse[0]?.matcher ?? '');
  const codex = /^matcher = "(.+)"$/m.exec(readFileSync(join(IMAGE, 'codex-requirements.toml'), 'utf8'))?.[1] ?? '';
  expect(CLAUDE_TOOLS.every((t) => claude.test(t))).toBe(true);
  expect(CODEX_TOOLS.every((t) => new RegExp(codex).test(t))).toBe(true);
  expect(claude.test('Workflow')).toBe(false);
  for (const tool of [...CLAUDE_TOOLS, ...CODEX_TOOLS]) {
    expect(hook({ T3CODE_THREAD_ID: 'mcp:abc' }, tool).code).toBe(2);
    expect(hook({}, tool).code).toBe(2);
  }
});

test('the managed settings deny the tools and hook them to the script, where user settings cannot undo it', () => {
  const settings = managed();
  expect(settings.permissions.deny).toEqual(CLAUDE_TOOLS);
  expect(settings.hooks.PreToolUse[0]?.matcher).toBe(`^(${CLAUDE_TOOLS.join('|')})$`);
  expect(settings.hooks.PreToolUse[0]?.hooks[0]?.command).toBe('/usr/local/bin/use-t3-threads');
  const docker = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  expect(docker).toContain('image/claude-managed-settings.json /etc/claude-code/managed-settings.json');
  expect(docker).toContain('image/codex-requirements.toml /etc/codex/requirements.toml');
  expect(docker).toContain('image/use-t3-threads /usr/local/bin/');
});

test('a folder a 644 COPY writes into is made first: COPY would make it 644 too, closed to the agent user', () => {
  const docker = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  const made = /install -d -m 755 (.+?) \\/.exec(docker)?.[1]?.split(' ') ?? [];
  const there = new Set(['/etc', '/etc/profile.d', '/usr/local/etc', ...made]); // the first three are in the base image
  const targets = [...docker.matchAll(/^COPY --chmod=644 .* (\/\S+)$/gm)].map((m) => m[1] ?? '');
  const folders = targets.map((t) => t.slice(0, t.lastIndexOf('/')));
  expect(folders).toContain('/etc/codex');
  expect(folders.filter((f) => !there.has(f))).toEqual([]);
});

test('Claude Code and Codex hook every shell and MCP call to the review guard', () => {
  const claude = managed().hooks.PreToolUse[1];
  const toml = Bun.TOML.parse(readFileSync(join(IMAGE, 'codex-requirements.toml'), 'utf8')) as {
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  const codex = toml.hooks.PreToolUse[1];
  for (const hooked of [claude, codex]) {
    expect(hooked?.hooks[0]?.command).toBe('/usr/local/bin/review-guard');
    const matches = new RegExp(hooked?.matcher ?? '');
    expect(
      ['Bash', 'mcp__github__merge_pull_request', 'mcp__claude_ai_Slack__slack_send_message'].every((t) =>
        matches.test(t),
      ),
    ).toBe(true);
    expect(matches.test('Read')).toBe(false);
  }
});

test("Claude Code and Codex stack a pull request T3 opened, and gh's shim is first on PATH", () => {
  const toml = Bun.TOML.parse(readFileSync(join(IMAGE, 'codex-requirements.toml'), 'utf8')) as {
    hooks: { PostToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  const claude = JSON.parse(readFileSync(join(IMAGE, 'claude-managed-settings.json'), 'utf8')) as typeof toml;
  for (const hooked of [claude.hooks.PostToolUse[0], toml.hooks.PostToolUse[0]]) {
    expect(hooked?.matcher).toBe('^mcp__t3-code__pull_request_create$');
    expect(hooked?.hooks[0]?.command).toBe('/usr/local/bin/agent-pr-stack --hook');
  }
  const docker = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  expect(docker).toContain('image/agent-gh /usr/local/lib/agent-shims/gh');
});

test('the Codex requirements pin its multi-agent features off and hook its subagent tools to the script', () => {
  const toml = Bun.TOML.parse(readFileSync(join(IMAGE, 'codex-requirements.toml'), 'utf8')) as {
    features: Record<string, boolean>;
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  expect(toml.features).toEqual({ multi_agent: false, multi_agent_v2: false });
  expect(toml.hooks.PreToolUse[0]?.hooks[0]?.command).toBe('/usr/local/bin/use-t3-threads');
});

test('the policy and Codex config put the RTK wrappers on the tool shells only, and no hook rewrites a command', () => {
  const settings = JSON.parse(readFileSync(join(IMAGE, 'claude-managed-settings.json'), 'utf8')) as {
    hooks: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]>;
  };
  // each only blocks
  expect(settings.hooks['PreToolUse']?.map((h) => h.matcher)).toEqual([
    '^(Agent|Task|TeamCreate)$',
    '^(Bash|mcp__.*)$',
    '^(Edit|MultiEdit|Write|NotebookEdit)$',
  ]);
  expect(JSON.stringify(settings)).not.toContain('rtk');
  const start = settings.hooks['SessionStart']?.[0]?.hooks[0]?.command ?? '';
  expect(start).toContain('CLAUDE_ENV_FILE'); // Claude's Bash tool shells alone, not its MCP servers or hooks
  expect(start).toContain('AGENT_TOOL_SHELL=1');
  const codex = Bun.TOML.parse(readFileSync(join(IMAGE, 'codex-config.toml'), 'utf8')) as {
    shell_environment_policy: { set: Record<string, string> };
  };
  expect(codex.shell_environment_policy.set).toEqual({ AGENT_TOOL_SHELL: '1' });
  expect(readFileSync(join(IMAGE, 'codex-requirements.toml'), 'utf8')).not.toContain('rtk');
  expect(existsSync(join(IMAGE, 'rtk-hook'))).toBe(false);
  const dockerfile = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  expect(dockerfile).toContain('image/rtk-shims/rtk-shim image/rtk-shims/commands /usr/local/lib/agent-rtk/');
  expect(dockerfile).toContain('image/codex-config.toml /etc/codex/config.toml');
  expect(dockerfile).toContain('rtk-oss-x86_64-unknown-linux-musl.tar.gz'); // the Apache-2.0 edition only
  expect(dockerfile).toContain('RTK_TELEMETRY_DISABLED=1');
});

const SHIM = join(IMAGE, 'rtk-shims', 'rtk-shim');
const SHIMMED = readFileSync(join(IMAGE, 'rtk-shims', 'commands'), 'utf8')
  .split('\n')
  .filter(Boolean);

// The wrappers in a folder first on PATH, a stand-in `rtk` that records what it was asked, and stand-in tools that
// print what they were run as. Returns the shim folder and an env.
function rtkShims(opts: { settings?: string; rtk?: boolean } = {}): { shims: string; env: Record<string, string> } {
  const home = join(dir, 'home');
  mkdirSync(join(home, '.config', 'agent'), { recursive: true });
  if (opts.settings !== undefined) writeFileSync(join(home, '.config', 'agent', 'settings.json'), opts.settings);
  const shims = join(dir, 'shims');
  const real = join(dir, 'real');
  mkdirSync(shims, { recursive: true });
  for (const name of SHIMMED) {
    copyFileSync(SHIM, join(shims, 'rtk-shim'));
    chmodSync(join(shims, 'rtk-shim'), 0o755);
    if (!existsSync(join(shims, name))) symlinkSync('rtk-shim', join(shims, name));
    executable(
      join(real, name),
      `#!/bin/sh\necho "real ${name} $*"; echo "tool-shell=\${AGENT_TOOL_SHELL:-unset}"; exit "\${EXIT:-0}"\n`,
    );
  }
  const bin = join(dir, 'bin');
  if (opts.rtk !== false) {
    executable(
      join(bin, 'rtk'),
      '#!/bin/sh\necho "rtk $*"; case $PATH in *shims*) echo path-has-shims=1;; *) echo path-has-shims=0;; esac; exit "${EXIT:-0}"\n',
    );
  }
  const path = [shims, real, bin, '/usr/bin', '/bin'].join(':');
  return { shims, env: { PATH: path, HOME: home, AGENT_TOOL_SHELL: '1' } };
}

function shimmed(args: string[], opts: Parameters<typeof rtkShims>[0] = {}, extra: Record<string, string> = {}): Ran {
  const { env } = rtkShims(opts);
  return run(args, { ...env, ...extra });
}

test('a wrapper hands the command to rtk, by default and while the setting is on, with the folder off PATH', () => {
  for (const settings of ['', '{}', '{"token_efficiency": true}']) {
    const out = shimmed(['git', 'status'], settings ? { settings } : {});
    expect(out.stdout).toBe('rtk git status\npath-has-shims=0\n'); // no loop back, nothing it starts sees the wrappers
  }
});

test('every command rtk filters has a wrapper, and the rtk subcommands match', () => {
  for (const name of ['git', 'ls', 'grep', 'rg', 'find', 'docker', 'vitest', 'eslint']) expect(SHIMMED).toContain(name);
  for (const name of ['ls', 'grep', 'rg', 'find', 'vitest', 'jest', 'pytest', 'tsc', 'prettier', 'ruff', 'mypy']) {
    expect(shimmed([name, 'x']).stdout).toStartWith(`rtk ${name} x\n`);
  }
  expect(shimmed(['eslint', 'src']).stdout).toStartWith('rtk lint src\n');
});

test('a wrapper runs the real command while token efficiency is off, with the key spaced either way', () => {
  for (const settings of ['{"token_efficiency": false}', '{"token_efficiency":false,"code_mode":true}']) {
    const out = shimmed(['git', 'status'], { settings });
    expect(out.stdout).toBe('real git status\ntool-shell=unset\n');
  }
});

test('a wrapper runs the real command when rtk is missing', () => {
  expect(shimmed(['git', 'status'], { rtk: false }).stdout).toBe('real git status\ntool-shell=unset\n');
});

test("an agent's git stays told apart from T3's behind the git wrapper", () => {
  const { env } = rtkShims({ rtk: false });
  writeFileSync(join(dir, 'real', 'git'), '#!/bin/sh\necho "agent-git=${AGENT_GIT_SHELL:-unset}"\n');
  expect(run(['git', 'status'], env).stdout).toBe('agent-git=1\n');
  expect(run(['git', 'status'], { ...env, AGENT_TOOL_SHELL: '' }).stdout).toBe('agent-git=unset\n');
});

test("exit codes pass through, rtk's and the real command's", () => {
  expect(shimmed(['git', 'status'], {}, { EXIT: '3' }).code).toBe(3);
  expect(shimmed(['git', 'status'], { settings: '{"token_efficiency":false}' }, { EXIT: '4' }).code).toBe(4);
});

test('machine output and unfiltered subcommands run the real command', () => {
  for (const args of [
    ['git', 'status', '--porcelain'],
    ['git', 'status', '--porcelain=v2', '-z'],
    ['git', '-C', 'x', 'status', '-s'],
    ['git', 'log', '--format=%H'],
    ['git', 'log', '--pretty=format:%H'],
    ['git', 'diff', '--name-only'],
    ['git', 'branch', '--show-current'],
    ['git', 'rev-parse', 'HEAD'],
    ['git', '-c', 'x=y', 'config', 'user.name'],
    ['git', 'ls-files'],
    ['git', 'worktree', 'list'],
    ['docker', 'ps', '--format', '{{.ID}}'],
    ['docker', 'ps', '-q'],
    ['docker', 'inspect', 'x'],
    ['find', '.', '-name', 'x', '-print0'],
    ['find', '.', '-exec', 'rm', '{}', ';'],
    ['grep', '-c', 'x', 'f'],
    ['grep', '-l', 'x', 'f'],
    ['rg', '--files'],
    ['rg', '--json', 'x'],
    ['bun', 'run', 'build'],
    ['bun', 'install'],
    ['go', 'list', './...'],
    ['cargo', 'metadata'],
  ]) {
    expect(shimmed(args).stdout).toStartWith(`real ${args[0]} `);
  }
  expect(shimmed(['bun', 'test']).stdout).toStartWith('rtk bun test\n');
  expect(shimmed(['git', '-C', 'x', 'status']).stdout).toStartWith('rtk git -C x status\n');
  expect(shimmed(['ls', '-l']).stdout).toStartWith('rtk ls -l\n');
});

test('a wrapper leaves piped input alone', () => {
  const { env } = rtkShims();
  expect(run(['sh', '-c', 'echo x | grep x'], env).stdout).toStartWith('real grep x\n');
});

test('git status --porcelain through the wrappers is raw, and the hook of a compressed commit sees the real git', () => {
  const { shims } = rtkShims();
  const repo = join(dir, 'repo');
  const hook = join(repo, '.git', 'hooks', 'pre-commit');
  const git = ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
  const quiet = { PATH: '/usr/bin:/bin', HOME: dir };
  expect(run(['git', 'init', '-q', repo], quiet).code).toBe(0);
  writeFileSync(join(repo, 'f'), 'x');
  // an rtk that runs the tool it is given, like the real one does, on the PATH it was handed
  executable(join(dir, 'bin', 'rtk'), '#!/bin/sh\nexec "$@"\n');
  executable(
    hook,
    `#!/bin/bash\n{ git status --porcelain; case ":$PATH:" in *:${shims}:*) echo -n shims=1;; *) echo -n shims=0;; esac; echo " shell=\${AGENT_TOOL_SHELL:-unset}"; } > "$HOME/hook.out"\n`,
  );
  const env = {
    PATH: [shims, join(dir, 'bin'), '/usr/bin', '/bin'].join(':'),
    HOME: dir,
    AGENT_TOOL_SHELL: '1',
    BASH_ENV: join(IMAGE, 'load-env.sh'),
    AGENT_RTK_SHIMS: shims,
  };
  const porcelain = run(['sh', '-c', 'cd "$0" && git status --porcelain', repo], env);
  expect(porcelain.stdout).toBe('?? f\n');
  expect(
    run(['sh', '-c', 'cd "$0" && git add f && git "$@"', repo, ...git.slice(1), 'commit', '-qm', 'x'], env).code,
  ).toBe(0);
  expect(readFileSync(join(dir, 'hook.out'), 'utf8')).toBe('A  f\nshims=0 shell=unset\n');
});

test('load-env.sh puts the wrappers first in a tool shell only, once', () => {
  const load = join(IMAGE, 'load-env.sh');
  const shell = (flag: string): string[] =>
    run(['bash', '-c', `${flag}; . "${load}"; . "${load}"; echo "$PATH" | tr : '\\n'`], {
      PATH: '/usr/bin:/bin',
      HOME: dir,
      AGENT_RTK_SHIMS: '/rtk',
    }).stdout.split('\n');
  expect(shell('export AGENT_TOOL_SHELL=1').slice(0, 2)).toEqual(['/rtk', '/usr/local/lib/agent-shims']);
  expect(shell('export AGENT_TOOL_SHELL=1').filter((p) => p === '/rtk')).toHaveLength(1);
  expect(shell('true')).not.toContain('/rtk'); // T3, Accounts, agent-tools, MCP servers, git hooks
  expect(shell('true')[0]).toBe('/usr/local/lib/agent-shims');
});

test("the policy turns on Claude Code's cache of connectors' tools, so a first message waits for fewer of them", () => {
  const settings = JSON.parse(readFileSync(join(IMAGE, 'claude-managed-settings.json'), 'utf8')) as {
    env: Record<string, string>;
  };
  expect(settings.env).toEqual({ DISABLE_AUTOUPDATER: '1', MCP_DISCOVERY_CACHE: '1' });
});

test("the policy lets a worktree's chat reach the workspace its links point into, without asking", () => {
  const settings = JSON.parse(readFileSync(join(IMAGE, 'claude-managed-settings.json'), 'utf8')) as {
    permissions: { additionalDirectories: string[] };
  };
  expect(settings.permissions.additionalDirectories).toEqual(['/workspace', '/tmp']);
});

const gcc = Bun.which('gcc');

// `android-emulator run` with a stand-in emulator (a small C program) in place of qemu.
function launch(mode: 'dumpable' | 'crash'): Ran {
  const lib = join(dir, 'nodump.so');
  expect(run(['gcc', '-shared', '-fPIC', '-o', lib, join(IMAGE, 'nodump.c')], { PATH }).code).toBe(0);
  const src = join(dir, 'probe.c');
  writeFileSync(
    src,
    '#include <signal.h>\n#include <stdio.h>\n#include <string.h>\n#include <sys/prctl.h>\n' +
      'int main(int c, char **v) { if (c > 1 && !strcmp(v[1], "crash")) raise(SIGSEGV);' +
      ' printf("%d\\n", prctl(PR_GET_DUMPABLE, 0, 0, 0, 0)); return 0; }\n',
  );
  const sdk = join(dir, 'sdk');
  expect(run(['gcc', '-o', join(dir, 'probe'), src], { PATH }).code).toBe(0);
  executable(join(sdk, 'emulator', 'emulator'), `#!/bin/sh\nexec ${join(dir, 'probe')} ${mode}\n`);
  return run(['bash', join(IMAGE, 'android-emulator'), 'run'], {
    PATH,
    ANDROID_SDK_ROOT: sdk,
    ANDROID_AVD_HOME: join(dir, 'avd'),
    AGENT_NODUMP: lib,
    HOME: dir,
  });
}

test.skipIf(!gcc)('the emulator runs non-dumpable', () => {
  const out = launch('dumpable');
  expect(out.stdout.trim()).toBe('0');
});

test.skipIf(!gcc)('a crashing emulator exits at once without a core', () => {
  const out = launch('crash');
  expect(out.signal).toBe('SIGSEGV');
  expect(readdirSync(dir).filter((f) => f.startsWith('core'))).toEqual([]);
});

// `android-emulator` with stand-ins for the emulator (a sleep), adb and supervisorctl, and fake memory and CPU files.
describe('phones of their own', () => {
  const SCRIPT = join(IMAGE, 'android-emulator');
  const FIRST = 15560;
  let env: Record<string, string> = {};

  const at = (...parts: string[]): string => join(dir, ...parts);
  const phone = (serial: string, ext = 'lease'): string => at('.local', 'state', 'android-phones', `${serial}.${ext}`);
  const used = (name: string): string => at('.local', 'state', name);
  const emulator = (...args: string[]): Ran => run(['bash', SCRIPT, ...args], env);
  const pid = (serial: string): number => Number(readFileSync(phone(serial), 'utf8').split(' ')[1]);
  const runs = (id: number): boolean => {
    try {
      return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${id}/stat`, 'utf8'));
    } catch {
      return false;
    }
  };
  const age = (path: string): void => {
    utimesSync(path, new Date(0), new Date(0));
  };
  const memory = (mb: number): void => {
    writeFileSync(at('meminfo'), `MemAvailable: ${mb * 1024} kB\n`);
  };
  // an idle machine of 32 cores with nothing taken by its host
  const processor = (): void => {
    mkdirSync(at('proc', 'pressure'), { recursive: true });
    writeFileSync(at('proc', 'pressure', 'cpu'), 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
    const cores = Array.from({ length: 32 }, (_, i) => `cpu${i} 0 0 0 100 0 0 0 0`);
    writeFileSync(at('proc', 'stat'), ['cpu 0 0 0 3200 0 0 0 0', ...cores, ''].join('\n'));
  };

  beforeEach(() => {
    executable(
      at('sdk', 'emulator', 'emulator'),
      `#!/bin/sh\necho "$@" >>"${dir}/args"\necho "$XDG_RUNTIME_DIR" >>"${dir}/daemons"\n: >"${dir}/up-$4"\nexec sleep 300\n`,
    );
    executable(
      at('sdk', 'platform-tools', 'adb'),
      `#!/bin/sh\necho "$@" >>"${dir}/adb.log"\ncase "$*" in\n  *getprop*) [ -e "${dir}/noboot" ] && exit\n    until [ -e "${dir}/up-\${2#emulator-}" ]; do sleep 0.02; done; echo 1 ;;\nesac\n`,
    );
    executable(at('bin', 'supervisorctl'), `#!/bin/sh\n[ -e "${dir}/shared" ] && echo "android RUNNING"\nexit 0\n`);
    mkdirSync(at('sdk', 'system-images', 'android-35', 'google_apis', 'x86_64'), { recursive: true });
    mkdirSync(at('cgroup'));
    writeFileSync(at('cgroup', 'memory.max'), 'max\n');
    writeFileSync(at('cgroup', 'cpu.max'), '3200000 100000\n');
    writeFileSync(at('kvm'), '');
    memory(64_000);
    processor();
    env = {
      PATH: `${at('bin')}:${PATH}`,
      HOME: dir,
      ANDROID_ENABLED: '1',
      ANDROID_KVM: at('kvm'),
      ANDROID_SDK_ROOT: at('sdk'),
      ANDROID_AVD_HOME: at('avd'),
      ANDROID_CGROUP: at('cgroup'),
      ANDROID_MEMINFO: at('meminfo'),
      ANDROID_FIRST_PORT: String(FIRST),
      ANDROID_WAIT_SECONDS: '0.1',
      ANDROID_PROC: at('proc'),
      ANDROID_DRI: at('dri'),
      ANDROID_SAMPLE_SECONDS: '0',
    };
  });

  afterEach(() => {
    const phones = at('.local', 'state', 'android-phones');
    if (!existsSync(phones)) return;
    for (const lease of readdirSync(phones).filter((f) => f.endsWith('.lease'))) {
      const id = pid(lease.slice(0, -'.lease'.length));
      if (runs(id)) process.kill(-id, 'SIGKILL');
    }
  });

  test('two takes get phones of their own, and give stops and deletes only its own', () => {
    const first = emulator('take');
    const second = emulator('take');
    expect(first.stdout).toBe(`emulator-${FIRST}\n`);
    expect(second.stdout).toBe(`emulator-${FIRST + 2}\n`);
    const [a, b] = [pid(`emulator-${FIRST}`), pid(`emulator-${FIRST + 2}`)];
    expect(readdirSync(at('avd')).filter((f) => f.endsWith('.ini'))).toHaveLength(2);
    expect(readFileSync(at('args'), 'utf8')).toContain(`-port ${FIRST + 2}`);
    expect(readFileSync(at('args'), 'utf8')).toContain('-no-window');
    expect(emulator('status').stdout).toContain(`taken: emulator-${FIRST} (running`);
    const daemons = readFileSync(at('daemons'), 'utf8').trim().split('\n');
    expect(new Set(daemons).size).toBe(2); // a network daemon each
    expect(daemons.every((folder) => existsSync(folder))).toBe(true);

    expect(emulator('give', `emulator-${FIRST}`).code).toBe(0);
    expect(runs(a)).toBe(false);
    expect(runs(b)).toBe(true);
    expect(readdirSync(at('avd')).filter((f) => f.endsWith('.ini'))).toHaveLength(1);
    for (const other of [`emulator-${FIRST}`, 'emulator-5554', '../x', '']) {
      const refused = emulator('give', other);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("not a phone 'android-emulator take' made");
    }
    expect(emulator('give', `emulator-${FIRST + 2}`).code).toBe(0);
    expect(runs(b)).toBe(false);
  });

  test('no room is exit code 3 and one line saying why: CPUs, memory, the container limit', () => {
    writeFileSync(at('cgroup', 'cpu.max'), '200000 100000\n'); // 2 CPUs still allow one
    expect(emulator('take').code).toBe(0);
    const full = emulator('take');
    expect(full.code).toBe(3);
    expect(full.stderr).toBe('no room for another phone: 1 phone is testing; the machine has no room for a second\n');

    writeFileSync(at('cgroup', 'cpu.max'), '3200000 100000\n');
    memory(10_000);
    expect(emulator('take').stderr).toContain('not enough free memory: 10000 MB, a phone needs 7168 MB');

    // 20 GB limit, 16 used, 4 of it file cache: 8 GB free
    memory(64_000);
    writeFileSync(at('cgroup', 'memory.max'), `${20 * 2 ** 30}\n`);
    writeFileSync(at('cgroup', 'memory.current'), `${16 * 2 ** 30}\n`);
    writeFileSync(at('cgroup', 'memory.stat'), `inactive_file ${3 * 2 ** 30}\nactive_file ${2 ** 30}\nshmem 9\n`);
    expect(emulator('take').stderr).toContain('not enough free memory: 8192 MB');
  });

  test('a phone still booting counts in full, and --wait waits for room', async () => {
    memory(15_000);
    writeFileSync(at('noboot'), '');
    const first = Bun.spawn(['bash', SCRIPT, 'take'], { env, stdout: 'pipe', stderr: 'ignore' });
    while (!existsSync(phone(`emulator-${FIRST}`))) await Bun.sleep(20);
    expect(emulator('take').stderr).toContain('not enough free memory: 7832 MB');
    const waiting = Bun.spawn(['bash', SCRIPT, 'take', '--wait'], { env, stdout: 'pipe', stderr: 'pipe' });
    await Bun.sleep(300);
    expect(waiting.exitCode).toBeNull();
    rmSync(at('noboot'));
    expect(await new Response(first.stdout).text()).toBe(`emulator-${FIRST}\n`);
    expect(await new Response(waiting.stdout).text()).toBe(`emulator-${FIRST + 2}\n`);
    expect(await new Response(waiting.stderr).text()).toContain('waiting for room: ');
  }, 20_000);

  test('the line is served in order of arrival and says who is ahead; room answers for more phones', async () => {
    expect(emulator('room').stdout).toBe('room: 2 more phone(s) can start now\n');
    env['ANDROID_MAX_PHONES'] = '1';
    expect(emulator('take').code).toBe(0);
    const wait = () => Bun.spawn(['bash', SCRIPT, 'take', '--wait'], { env, stdout: 'pipe', stderr: 'pipe' });
    const tickets = (): number => {
      const queue = at('.local', 'state', 'android-phones', 'queue');
      return readdirSync(queue).filter((f) => f.endsWith('.ticket')).length;
    };
    const first = wait();
    while (tickets() < 1) await Bun.sleep(20);
    const second = wait();
    while (tickets() < 2) await Bun.sleep(20);
    expect(emulator('room', '1').stdout).toBe('no room: 2 waiting in line for a phone\n');
    expect(emulator('take').stderr).toContain('no room for another phone: 2 ahead of you in line; ');

    expect(emulator('give', `emulator-${FIRST}`).code).toBe(0);
    expect(await new Response(first.stdout).text()).toBe(`emulator-${FIRST}\n`);
    expect(second.exitCode).toBeNull();
    second.kill();
    await second.exited;
    expect(await new Response(second.stderr).text()).toContain('waiting for room: 1 ahead of you in line; ');
    expect(tickets()).toBe(0);
  }, 20_000);

  test('two takes at once for the last place give one phone', async () => {
    env['ANDROID_MAX_PHONES'] = '1';
    const both = [0, 1].map(() => Bun.spawn(['bash', SCRIPT, 'take'], { env, stdout: 'pipe', stderr: 'ignore' }));
    const codes = await Promise.all(both.map((p) => p.exited));
    expect(codes.toSorted((a, b) => a - b)).toEqual([0, 3]);
  }, 20_000);

  test('a port something listens on is skipped', () => {
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    try {
      const taken = server.port - (server.port % 2);
      env['ANDROID_FIRST_PORT'] = String(taken);
      expect(emulator('take').stdout).toBe(`emulator-${taken + 2}\n`);
    } finally {
      server.stop(true);
    }
  });

  test('a phone that never boots is given back', () => {
    writeFileSync(at('noboot'), '');
    env['ANDROID_BOOT_TIMEOUT'] = '0';
    const failed = emulator('take');
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('did not boot');
    expect(existsSync(phone(`emulator-${FIRST}`))).toBe(false);
    expect(readdirSync(at('avd'))).toEqual([]);
  });

  test('the reaper takes back an idle phone and a dead one, and leaves a busy one', async () => {
    for (let i = 0; i < 3; i++) expect(emulator('take').code).toBe(0);
    const [idle, dead, busy] = [`emulator-${FIRST}`, `emulator-${FIRST + 2}`, `emulator-${FIRST + 4}`];
    const [idlePid, busyPid, deadPid] = [pid(idle), pid(busy), pid(dead)];
    process.kill(-deadPid, 'SIGKILL');
    while (runs(deadPid)) await Bun.sleep(20);
    age(used(`android-used-${idle}`));
    expect(emulator('reap', 'once').code).toBe(0);
    expect([idle, dead, busy].map((s) => existsSync(phone(s)))).toEqual([false, false, true]);
    expect(runs(idlePid)).toBe(false);
    expect(runs(busyPid)).toBe(true);
  });

  test('adb use without a serial counts for the only phone', () => {
    expect(emulator('take').code).toBe(0);
    const serial = `emulator-${FIRST}`;
    age(used(`android-used-${serial}`));
    writeFileSync(used('android-used'), '');
    expect(emulator('reap', 'once').code).toBe(0);
    expect(existsSync(phone(serial))).toBe(true);
    age(used('android-used'));
    expect(emulator('reap', 'once').code).toBe(0);
    expect(existsSync(phone(serial))).toBe(false);
  });

  test('a reused pid is not the phone', () => {
    expect(emulator('take').code).toBe(0);
    const serial = `emulator-${FIRST}`;
    const id = pid(serial);
    const [avd, , , since] = readFileSync(phone(serial), 'utf8').trim().split(' ');
    writeFileSync(phone(serial), `${avd} ${id} 1 ${since}\n`);
    expect(emulator('give', serial).code).toBe(0);
    expect(runs(id)).toBe(true); // not ours, so left alone
    process.kill(-id, 'SIGKILL');
  });

  test("the shared phone's stop and reaper act on it alone", () => {
    expect(emulator('take').code).toBe(0);
    const id = pid(`emulator-${FIRST}`);
    expect(emulator('stop').code).toBe(0); // the shared one is off: adb is not told to kill anything
    expect(readFileSync(at('adb.log'), 'utf8')).not.toContain('emu kill');
    writeFileSync(at('shared'), '');
    writeFileSync(used('android-used'), '');
    writeFileSync(used('android-used-emulator-5554'), '');
    age(used('android-used'));
    age(used('android-used-emulator-5554'));
    expect(emulator('reap', 'once').stdout).toContain('stopping the emulator'); // a busy taken phone doesn't keep it up
    expect(readFileSync(at('adb.log'), 'utf8')).toContain('-s emulator-5554 emu kill');
    expect(runs(id)).toBe(true);
  });

  test('build-lock runs one build at a time and passes the exit code', async () => {
    const build = `echo in >>"${dir}/builds"; sleep 0.3; echo out >>"${dir}/builds"; exit 7`;
    const both = [0, 1].map(() =>
      Bun.spawn(['bash', SCRIPT, 'build-lock', 'sh', '-c', build], { env, stderr: 'pipe' }),
    );
    expect(await Promise.all(both.map((p) => p.exited))).toEqual([7, 7]);
    expect(readFileSync(at('builds'), 'utf8')).toBe('in\nout\nin\nout\n');
    const said = await Promise.all(both.map((p) => new Response(p.stderr).text()));
    expect(said.join('')).toBe('waiting for another native build to finish...\n');
  });

  test('the adb wrapper records use for the phone a call names', () => {
    const wrapper = (args: string[], more: Record<string, string> = {}): string[] => {
      rmSync(at('.local'), { recursive: true, force: true });
      expect(run(['sh', join(IMAGE, 'adb'), ...args], { ...env, ...more }).code).toBe(0);
      return readdirSync(at('.local', 'state'));
    };
    expect(wrapper(['-s', 'emulator-5560', 'shell', 'ls'])).toEqual(['android-used-emulator-5560']);
    expect(wrapper(['shell', 'ls'], { ANDROID_SERIAL: 'emulator-5562' })).toEqual(['android-used-emulator-5562']);
    expect(wrapper(['shell', 'thing', '-s', 'emulator-5560'])).toEqual(['android-used']);
    expect(wrapper(['devices'])).toEqual(['android-used']);
  });
});
