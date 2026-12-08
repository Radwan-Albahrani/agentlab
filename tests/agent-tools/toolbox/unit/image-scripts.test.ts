// The image's shell scripts that stay shell (tools.sh, the Docker engine wrappers, the T3 threads hook, the emulator's
// non-dumpable preload), tested as the Python suite did.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
    code: p.exitCode,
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

test('supervisord starts the engine through the wrapper', () => {
  const conf = readFileSync(join(IMAGE, 'supervisord.conf'), 'utf8');
  const section = conf.split('[program:dockerd]')[1]?.split('[program:')[0] ?? '';
  expect(section).toContain('command=nice -n 10 /usr/local/bin/agent-dockerd');
  expect(section).toContain('autostart=false');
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

test('the Codex requirements pin its multi-agent features off and hook its subagent tools to the script', () => {
  const toml = Bun.TOML.parse(readFileSync(join(IMAGE, 'codex-requirements.toml'), 'utf8')) as {
    features: Record<string, boolean>;
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  expect(toml.features).toEqual({ multi_agent: false, multi_agent_v2: false });
  expect(toml.hooks.PreToolUse[0]?.hooks[0]?.command).toBe('/usr/local/bin/use-t3-threads');
});

test('the policy hooks every Bash command to rtk, switchable, beside the subagent hook', () => {
  const settings = JSON.parse(readFileSync(join(IMAGE, 'claude-managed-settings.json'), 'utf8')) as {
    hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string; timeout: number }[] }[] };
  };
  const bash = settings.hooks.PreToolUse.find((h) => h.matcher === 'Bash');
  expect(bash?.hooks).toEqual([{ type: 'command', command: '/usr/local/bin/rtk-hook claude', timeout: 5 }]);
  expect(settings.hooks.PreToolUse).toHaveLength(2);
  const dockerfile = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');
  expect(dockerfile).toContain('COPY --chmod=755 image/rtk-hook /usr/local/bin/');
  expect(dockerfile).toContain('rtk-oss-x86_64-unknown-linux-musl.tar.gz'); // the Apache-2.0 edition only
  expect(dockerfile).toContain('RTK_TELEMETRY_DISABLED=1');
});

// rtk-hook with a stand-in `rtk` that records what it was asked and answers like `rtk hook`.
function rtkHook(settings: string | null, rtk: string | null = '#!/bin/sh\necho "rtk $*" >> "$HOME/ran"; cat\n'): Ran {
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  if (settings !== null) {
    mkdirSync(join(home, '.config', 'agent'), { recursive: true });
    writeFileSync(join(home, '.config', 'agent', 'settings.json'), settings);
  }
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  if (rtk !== null) executable(join(bin, 'rtk'), rtk);
  const path = `${bin}:${PATH.split(':')
    .filter((p) => !existsSync(join(p, 'rtk')))
    .join(':')}`;
  return run(['sh', join(IMAGE, 'rtk-hook'), 'claude'], { PATH: path, HOME: home }, '{"tool_name":"Bash"}');
}

test('rtk-hook hands the hook call to rtk, by default and when the setting is on', () => {
  for (const settings of [null, '{}', '{"token_efficiency": true}']) {
    rmSync(join(dir, 'home'), { recursive: true, force: true });
    const out = rtkHook(settings);
    expect(out.code).toBe(0);
    expect(out.stdout).toBe('{"tool_name":"Bash"}'); // rtk's answer, stdin passed through
    expect(readFileSync(join(dir, 'home', 'ran'), 'utf8')).toBe('rtk hook claude\n');
  }
});

test('rtk-hook does nothing while token efficiency is off, with the key spaced either way', () => {
  for (const settings of ['{"token_efficiency": false}', '{"token_efficiency":false,"code_mode":true}']) {
    rmSync(join(dir, 'home'), { recursive: true, force: true });
    const out = rtkHook(settings);
    expect({ code: out.code, stdout: out.stdout }).toEqual({ code: 0, stdout: '' });
    expect(existsSync(join(dir, 'home', 'ran'))).toBe(false);
  }
});

test('rtk-hook lets the command run as asked when rtk is missing or fails', () => {
  const missing = rtkHook(null, null);
  expect({ code: missing.code, stdout: missing.stdout }).toEqual({ code: 0, stdout: '' });
  rmSync(join(dir, 'bin'), { recursive: true, force: true });
  const failing = rtkHook(null, '#!/bin/sh\necho partial; echo boom >&2; exit 2\n'); // exit 2 would block the command
  expect({ code: failing.code, stdout: failing.stdout, stderr: failing.stderr }).toEqual({
    code: 0,
    stdout: '',
    stderr: '',
  });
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
