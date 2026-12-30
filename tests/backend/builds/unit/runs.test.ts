// Build runs' own rules: the flags the host passes to docker, which folders a job may run in, how an end is read, what
// the gate hands over, and gradle reaching it by name and by path. No docker, no host.
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { BuildsAskService } from '#backend/src/features/builds/index.ts';
import { forwarded, gateName, isQuick, toolArgs } from '#backend/src/features/builds/utils/gate.ts';
import {
  envFile,
  folderRefusal,
  interruption,
  runArgs,
  type Spec,
} from '#backend/src/features/builds/utils/run-container.ts';

const dir = mkdtempSync(join(tmpdir(), 'build-runs-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const IMAGE = join(import.meta.dir, '..', '..', '..', '..', 'image');

const workspace = join(dir, 'workspace');
mkdirSync(join(workspace, 'app'), { recursive: true });
mkdirSync(join(dir, 'secrets'), { recursive: true });
symlinkSync(join(dir, 'secrets'), join(workspace, 'link'));
const spec: Spec = {
  image: 'sha256:abc',
  user: 'agent',
  runtime: 'runc',
  hostname: 'sara',
  binds: [
    { source: join(dir, 'home'), target: '/home/agent', ro: false },
    { source: workspace, target: '/workspace', ro: false },
    { source: join(dir, 'releases'), target: '/opt/agentlab/releases', ro: true },
  ],
};

test('docker gets exactly these flags: nothing privileged, no socket, no host network', () => {
  const args = runArgs({
    id: 'sara~app~1',
    agent: 'sara',
    subnet: '10.207.1.0/24',
    slot: 1,
    spec,
    command: ['./gradlew', 'assembleRelease'],
    cwd: '/workspace/app',
    memoryMb: 8192,
    cpus: 4,
    pids: 16384,
    envPath: '/state/x.env',
    attempt: 1,
    why: '',
  });
  const image = args.indexOf('sha256:abc');
  expect(args.slice(0, image)).toEqual(
    [
      'docker run --detach --name agentlab-build-sara_app_1',
      '--label agentlab.build=sara~app~1 --label agentlab.build.agent=sara --label agentlab.build.slot=1',
      '--network agentlab-sara --ip 10.207.1.5 --hostname sara --cgroup-parent agentlab.slice',
      '--memory 8192m --memory-swap 8192m --cpus 4 --cpu-shares 512 --pids-limit 16384 --oom-score-adj 500',
      '--shm-size 1g --init --restart no --no-healthcheck --security-opt no-new-privileges --user agent',
      '--workdir /workspace/app --env-file /state/x.env',
      `--volume ${join(dir, 'home')}:/home/agent --volume ${workspace}:/workspace`,
      `--volume ${join(dir, 'releases')}:/opt/agentlab/releases:ro --entrypoint /bin/bash`,
    ]
      .join(' ')
      .split(' '),
  );
  expect(args.slice(-2)).toEqual(['./gradlew', 'assembleRelease']);
  expect(args).toContain('/home/agent/.local/state/agent-builds/logs/sara~app~1.log');
});

test('a folder must be a real one below a writable mount', () => {
  expect(folderRefusal(spec, '/workspace/app')).toBe('');
  expect(folderRefusal(spec, '/workspace')).toBe('');
  expect(folderRefusal(spec, '/etc')).toContain('inside your home');
  expect(folderRefusal(spec, '/workspace/../etc')).toContain('inside your home');
  expect(folderRefusal(spec, '/opt/agentlab/releases')).toContain('inside your home');
  expect(folderRefusal(spec, '/workspace/link')).toContain('link');
  expect(folderRefusal(spec, '/workspace/none')).toContain('missing');
});

test("the env-file: the agent's own, the caller's few on top, then the job's mark", () => {
  const text = envFile(['A=1', 'B=two=2', 'M=a\nb'], { A: '9' }, 'sara~x~1');
  expect(text).toBe('A=9\nB=two=2\nAGENTLAB_BUILD_JOB=sara~x~1\n');
});

test('an end from outside is run again; the command’s own end is not', () => {
  const state = (ExitCode: number, OOMKilled = false) => ({ Status: 'exited', ExitCode, OOMKilled });
  expect(interruption(state(0), true)).toBe('');
  expect(interruption(state(1), false)).toBe('');
  expect(interruption(state(1), true)).toBe('the machine restarted');
  expect(interruption(state(1, true), false)).toBe('it ran out of memory');
  expect(interruption(state(137), false)).toContain('killed');
  expect(interruption(state(143), false)).toBe('it was stopped');
});

describe('the gate', () => {
  test('quick calls stay in the agent, builds do not', () => {
    for (const args of [
      ['--version'],
      ['--stop'],
      ['tasks'],
      [':app:dependencies'],
      ['-q', 'help'],
      ['-p', 'x', 'tasks'],
    ])
      expect(isQuick('gradle', args)).toBe(true);
    for (const args of [[], ['assembleRelease'], ['tasks', 'build'], ['-p', 'android', 'bundle']])
      expect(isQuick('gradle', args)).toBe(false);
    expect(isQuick('cargo', ['build'])).toBe(false);
  });

  test("the tool's arguments come out of a JVM's command", () => {
    const java = '/usr/lib/jvm/bin/java';
    expect(toolArgs([java, '-Xmx1g', '-classpath', 'w.jar', 'org.gradle.wrapper.GradleWrapperMain', 'build'])).toEqual([
      'build',
    ]);
    expect(toolArgs([java, '-jar', '/a/gradle/wrapper/gradle-wrapper.jar', 'test'])).toEqual(['test']);
    expect(toolArgs(['/opt/gradle/bin/gradle', 'build'])).toEqual(['build']);
  });

  test('the same build gets the same name, and only what a tool reads is carried', () => {
    expect(gateName('gradle', '/workspace/My App/android', ['a'])).toMatch(/^android-[0-9a-f]{10}$/);
    expect(gateName('gradle', '/w/a', ['x'])).toBe(gateName('gradle', '/w/a', ['x']));
    expect(gateName('gradle', '/w/a', ['x'])).not.toBe(gateName('gradle', '/w/a', ['y']));
    const env = { PATH: '/bin', ORG_GRADLE_PROJECT_x: '1', GH_TOKEN: 'x'.repeat(12), EXTRA: '2', CI: 'a\nb' };
    expect(forwarded(env, ['EXTRA'])).toEqual({ PATH: '/bin', ORG_GRADLE_PROJECT_x: '1', EXTRA: '2' });
  });

  const gate = async (env: Record<string, string>, host: object | null, argv: string[]) => {
    const home = mkdtempSync(join(dir, 'home-'));
    if (host) {
      mkdirSync(join(home, '.local/state/agent-builds'), { recursive: true });
      writeFileSync(join(home, '.local/state/agent-builds/host.json'), JSON.stringify(host));
    }
    let err = '';
    const asked = BuildsAskService.make().run(['gate', 'gradle', '--', ...argv], {
      cwd: dir,
      env: { ...env, PATH: process.env['PATH'] ?? '' },
      home,
      out: () => undefined,
      err: (t) => {
        err += t;
      },
      pollMs: 5,
      answerMs: 30,
    });
    const code = await Effect.runPromise(asked);
    return { code, err };
  };
  const on = { at: Date.now(), enabled: true, tools: ['gradle'] };
  // the real tool stands in: it ends with 7 when it runs here
  const here = ['sh', '-c', 'exit 7'];

  test('runs off, no host, inside a job: the tool runs here as before', async () => {
    expect((await gate({}, null, here)).code).toBe(7);
    expect((await gate({}, { ...on, enabled: false }, here)).code).toBe(7);
    expect((await gate({}, { ...on, tools: [] }, here)).code).toBe(7);
    expect((await gate({ AGENTLAB_BUILD_JOB: 'x' }, on, here)).code).toBe(7);
  });

  test('a host that stopped answering: one line, and nothing is built here', async () => {
    const got = await gate({}, { ...on, at: 0 }, here);
    expect(got.code).toBe(1);
    expect(got.err).toBe(
      "shared-build: the host isn't answering, so this gradle build was not started: run it again in a minute\n",
    );
  });
});

// The two ways gradle is started, against the real shim and the real preload library with a fake gate.
describe.skipIf(!Bun.which('gcc'))('gradle reaches the gate', () => {
  const home = join(dir, 'preload-home');
  const tools = join(home, '.local/state/agent-builds/shims');
  mkdirSync(tools, { recursive: true });
  const gate = join(dir, 'gate');
  writeFileSync(gate, `#!/bin/sh\necho "$@" >>${join(dir, 'asked')}\n`);
  chmodSync(gate, 0o755);
  const lib = join(dir, 'gate.so');
  const built = Bun.spawnSync(['gcc', '-shared', '-fPIC', `-DGATE="${gate}"`, '-o', lib, join(IMAGE, 'build-gate.c')]);
  // any binary named java: what the library looks at is the name and the arguments
  const bin = join(dir, 'jvm');
  mkdirSync(bin, { recursive: true });
  const java = join(bin, 'java');
  Bun.spawnSync(['cp', Bun.which('true') ?? '/bin/true', java]);
  const run = (argv: string[], env: Record<string, string> = {}) => {
    rmSync(join(dir, 'asked'), { force: true });
    Bun.spawnSync(argv, { env: { HOME: home, PATH: process.env['PATH'] ?? '', LD_PRELOAD: lib, ...env } });
    try {
      return readFileSync(join(dir, 'asked'), 'utf8').trim();
    } catch {
      return '';
    }
  };

  test('./gradlew by its path; not while off, inside a job, or for another java program', () => {
    expect(built.exitCode).toBe(0);
    // what a gradlew script ends with
    const gradlew = join(dir, 'gradlew');
    writeFileSync(gradlew, `#!/bin/sh\nexec ${java} -jar /x/gradle/wrapper/gradle-wrapper.jar "$@"\n`);
    chmodSync(gradlew, 0o755);
    rmSync(join(tools, 'tools'), { force: true });
    expect(run([gradlew, 'assemble'])).toBe('');
    writeFileSync(join(tools, 'tools'), 'gradle\n');
    expect(run([gradlew, 'assemble'])).toBe(
      `gate gradle -- ${java} -jar /x/gradle/wrapper/gradle-wrapper.jar assemble`,
    );
    expect(run([java, '-classpath', 'w', 'org.gradle.wrapper.GradleWrapperMain', 'x'])).toContain('gate gradle --');
    expect(run([gradlew, 'assemble'], { AGENTLAB_BUILD_JOB: 'j' })).toBe('');
    expect(run([java, '-jar', 'other.jar'])).toBe('');
  });

  test('gradle by name goes through the shim; inside a job the real one runs', () => {
    const shims = join(dir, 'shimmed');
    const real = join(dir, 'real');
    mkdirSync(shims, { recursive: true });
    mkdirSync(real, { recursive: true });
    symlinkSync(join(IMAGE, 'throttle', 'shim'), join(shims, 'gradle'));
    writeFileSync(join(real, 'gradle'), `#!/bin/sh\necho real "$@" >>${join(dir, 'asked')}\n`);
    chmodSync(join(real, 'gradle'), 0o755);
    writeFileSync(join(tools, 'tools'), 'gradle\n');
    // the shim is called by its link; what it finds on PATH is the real tool
    const env = { PATH: `${real}:/usr/bin:/bin`, AGENTLAB_BUILD_GATE: gate, BASH_ENV: '' };
    expect(run([join(shims, 'gradle'), 'build'], { ...env, LD_PRELOAD: '' })).toBe(
      `gate gradle -- ${join(real, 'gradle')} build`,
    );
    expect(run([join(shims, 'gradle'), 'build'], { ...env, LD_PRELOAD: '', AGENTLAB_BUILD_JOB: 'j' })).toBe(
      'real build',
    );
  });
});
