// Build runs end to end on a real queue: `shared-build run` in an agent's home, the watcher's intake and job, and a
// docker that is a map. Never the real one.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connection, jobsApi, queueOf, stopWorkers, workerOf } from '@agentlab/platform/queue';
import type { Queue, Worker } from 'bullmq';
import { Effect } from 'effect';
import { Runner } from '#backend/src/core/runner.ts';
import { BuildsAskService, BuildsHostService, type RunsRun } from '#backend/src/features/builds/index.ts';
import { BUILDS_QUEUE } from '@agentlab/core/build-runs';
import { buildRunJob } from '#backend/src/features/builds/utils/run-job.ts';
import { handlers } from '#backend/src/features/jobs/utils/worker.ts';
import { fakeHost, type Fake } from '#tests/backend/support/host/helpers.ts';

const runsCli = (args: string[], run: RunsRun): Promise<number> =>
  Effect.runPromise(BuildsAskService.make().run(args, run));

const socket = process.env['AGENTLAB_TEST_QUEUE'];

interface Box {
  labels: Record<string, string>;
  argv: string[];
  env: string;
  state: { Status: string; ExitCode: number; OOMKilled: boolean };
}

describe.skipIf(!socket)('build runs', () => {
  let data = '';
  let fake: Fake;
  let queue: Queue;
  let worker: Worker;
  let watcher: ReturnType<typeof BuildsHostService.make>;
  const tick = (at?: number): Promise<void> => Effect.runPromise(watcher.tick(at));
  let stop = new AbortController();
  let ticks: Promise<void>;
  let boot = 'first';
  let agentUp = true;
  const boxes = new Map<string, Box>();
  const execs: string[][] = [];
  const home = (): string => join(data, 'agents', 'sara', 'home');
  const workspace = (): string => join(data, 'agents', 'sara', 'workspace');

  const agent = () => ({
    Id: 'agent-id',
    Image: 'sha256:pinned',
    Config: { User: 'agent', Hostname: 'sara', Env: ['HOME=/home/agent', 'GH_TOKEN=x'], Labels: {} },
    HostConfig: { Runtime: 'runc' },
    Mounts: [
      { Type: 'bind', Source: home(), Destination: '/home/agent', RW: true },
      { Type: 'bind', Source: workspace(), Destination: '/workspace', RW: true },
    ],
    State: { Status: 'running', ExitCode: 0, OOMKilled: false },
  });

  const docker = (cmd: string[]): { code: number; out: string } => {
    const ok = (out = '') => ({ code: 0, out });
    const last = cmd.at(-1) ?? '';
    if (cmd[0] === 'nft') return ok('elements = { 10.207.1.4, 10.207.1.5 }');
    const [, verb] = cmd;
    if (verb === 'inspect' && cmd[2] === '--type') {
      const box = boxes.get(last);
      if (!box) return { code: 1, out: `Error: No such container: ${last}` };
      return ok(JSON.stringify([{ Id: last, State: box.state }]));
    }
    if (verb === 'inspect') return ok(JSON.stringify([agent()]));
    if (verb === 'ps' && cmd.includes('-q')) return ok(agentUp ? 'agent-id' : '');
    if (verb === 'ps')
      return ok(
        [...boxes.values()]
          .map((b) => ['agentlab.build', 'agentlab.build.agent', 'agentlab.build.slot'].map((l) => b.labels[l]))
          .map((l) => l.join('\t'))
          .join('\n'),
      );
    if (verb === 'rm') {
      boxes.delete(last);
      return ok();
    }
    if (verb === 'exec') {
      execs.push(cmd);
      return ok('Stored');
    }
    if (verb === 'run') {
      const labels = Object.fromEntries(
        cmd.flatMap((a, i) => (a === '--label' ? [(cmd[i + 1] ?? '').split('=') as [string, string]] : [])),
      );
      boxes.set(cmd[cmd.indexOf('--name') + 1] ?? '', {
        labels,
        argv: cmd,
        env: readFileSync(cmd[cmd.indexOf('--env-file') + 1] ?? '', 'utf8'),
        state: { Status: 'running', ExitCode: 0, OOMKilled: false },
      });
      return ok('new-id');
    }
    return { code: 1, out: `unexpected ${cmd.join(' ')}` };
  };

  const startWorker = (): Worker =>
    workerOf(
      BUILDS_QUEUE,
      handlers(
        fake.host,
        { builds: { pollMs: 10, boot: () => boot, cpus: 1, cgroups: join(data, 'cg') } },
        Runner.make(Effect),
      ).filter((h) => h.def.queue === BUILDS_QUEUE),
      connection(socket),
      { concurrency: 4 },
      0,
    );

  beforeEach(async () => {
    data = mkdtempSync(join(tmpdir(), 'runs-'));
    fake = fakeHost({ data });
    fake.answer = (cmd) => docker(cmd);
    mkdirSync(join(workspace(), 'app'), { recursive: true });
    boxes.clear();
    execs.length = 0;
    boot = 'first';
    agentUp = true;
    queue = queueOf(BUILDS_QUEUE, connection(socket));
    await queue.obliterate({ force: true });
    watcher = BuildsHostService.make(fake.host, queue);
    worker = startWorker();
    let now = Date.now();
    stop = new AbortController();
    const { signal } = stop;
    ticks = (async () => {
      while (!signal.aborted) {
        now += 40_000; // every tick a heartbeat and a reconcile
        await tick(now);
        await Bun.sleep(10);
      }
    })();
    await tick();
  });

  afterEach(async () => {
    stop.abort();
    await ticks;
    await stopWorkers([worker]);
    await queue.close();
    rmSync(data, { recursive: true, force: true });
  });
  afterAll(() => {
    boxes.clear();
  });

  const cli = (args: string[]) => {
    const said = { out: '', err: '' };
    const code = runsCli(args, {
      cwd: '/workspace/app',
      env: { PATH: '/usr/bin', SECRET_OF_A_CHAT: 'x' },
      home: home(),
      out: (t) => {
        said.out += typeof t === 'string' ? t : new TextDecoder().decode(t);
      },
      err: (t) => {
        said.err += t;
      },
      pollMs: 10,
      answerMs: 5000,
    });
    return { code, said };
  };

  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; i < 500 && !ok(); i++) await Bun.sleep(10);
    expect(ok()).toBe(true);
  };
  // the host took its ask: it follows that run now
  const followed = ({ said }: ReturnType<typeof cli>): boolean => said.err.includes('runs beside this container');
  const running = (): [string, Box] | undefined => [...boxes].find(([, b]) => b.state.Status === 'running');
  const state = (name: string): { state?: string; note?: string; exit?: number } => {
    try {
      const file = join(home(), '.local/state/agent-builds/runs', `${name}.json`);
      return JSON.parse(readFileSync(file, 'utf8')) as { state?: string; note?: string; exit?: number };
    } catch {
      return {};
    }
  };
  // the job's command printing, then ending
  const finish = (exit: number, extra: Partial<Box['state']> = {}, output = '') => {
    const [name, box] = running() ?? [];
    if (!name || !box) throw new Error('nothing runs');
    const id = box.labels['agentlab.build'] ?? '';
    if (output) appendFileSync(join(home(), '.local/state/agent-builds/logs', `${id}.log`), output);
    box.state = { Status: 'exited', ExitCode: exit, OOMKilled: false, ...extra };
  };

  test('runs beside the agent and returns its output and exit code; the same name joins it', async () => {
    const first = cli(['run', 'app', '--memory', '64g', '--', './build.sh', '-x']);
    await until(() => running() !== undefined);
    const second = cli(['run', 'app', '--', './build.sh', '-x']);
    await until(() => followed(second));
    expect(boxes.size).toBe(1);
    const [, box] = running() ?? [];
    expect(box?.argv.slice(-2)).toEqual(['./build.sh', '-x']);
    expect(box?.argv[box.argv.indexOf('--ip') + 1]).toBe('10.207.1.4');
    expect(box?.argv[box.argv.indexOf('--memory') + 1]).toBe('16384m'); // capped by the cluster
    expect(box?.argv.join(' ')).not.toContain('GH_TOKEN');
    expect(box?.env).toContain('GH_TOKEN=x\n');
    expect(box?.env).toContain('PATH=/usr/bin\n');
    expect(box?.env).not.toContain('SECRET_OF_A_CHAT');
    finish(3, {}, 'compiled\n');
    expect(await first.code).toBe(3);
    expect(await second.code).toBe(3);
    expect(first.said.out).toBe('compiled\n');
    expect(second.said.out).toBe('compiled\n');
    expect(boxes.size).toBe(0);
    expect(state('app')).toMatchObject({ state: 'failed', exit: 3 });
    expect(existsSync(join(data, 'state/builds')) && !existsSync(join(data, 'state/builds/x'))).toBe(true);
  });

  test('a watcher restart and a recreated agent leave the job alone; the new watcher follows it', async () => {
    expect(await cli(['run', 'app', '--detach', '--', 'make']).code).toBe(0);
    await until(() => state('app').state === 'running');
    await stopWorkers([worker]);
    agentUp = false;
    expect([...boxes.values()][0]?.state.Status).toBe('running');
    worker = startWorker();
    await Bun.sleep(100);
    expect(boxes.size).toBe(1);
    finish(0);
    await until(() => state('app').state === 'succeeded');
    const followed = cli(['log', 'app', '-f']);
    expect(await followed.code).toBe(0);
  });

  test('killed for memory: run again twice, then failed with why', async () => {
    const run = cli(['run', 'app', '--', 'make']);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await until(() => running()?.[1].argv.includes(String(attempt)) === true);
      finish(137, { OOMKilled: true });
      await until(() => !running() || running()?.[1].argv.includes(String(attempt + 1)) === true);
    }
    expect(await run.code).toBe(137);
    expect(run.said.err).toContain('gave up after 3 tries: it ran out of memory');
    expect(boxes.size).toBe(0);
  });

  test('a reboot: the exited container is run again', async () => {
    const run = cli(['run', 'app', '--', 'make']);
    await until(() => running() !== undefined);
    await stopWorkers([worker]);
    finish(255);
    boot = 'second';
    worker = startWorker();
    await until(() => running() !== undefined);
    expect(running()?.[1].argv).toContain('the machine restarted');
    finish(0);
    expect(await run.code).toBe(0);
  });

  test('gradle handed over by the gate is a build run; started again, it is the same one', async () => {
    await until(() => existsSync(join(home(), '.local/state/agent-builds/host.json')));
    const argv = ['gate', 'gradle', '--', '/opt/gradle/bin/gradle', 'assembleRelease'];
    const first = cli(argv);
    await until(() => running() !== undefined);
    const again = cli(argv);
    await until(() => followed(again));
    expect(boxes.size).toBe(1);
    expect(running()?.[1].argv.slice(-3)).toEqual(['/opt/gradle/bin/gradle', 'assembleRelease', '--no-daemon']);
    finish(0);
    expect(await first.code).toBe(0);
    expect(await again.code).toBe(0);
  });

  test('cancel stops the container and the followers hear of it', async () => {
    const run = cli(['run', 'app', '--', 'make']);
    await until(() => state('app').state === 'running');
    const cancelled = cli(['cancel', 'app']);
    expect(await cancelled.code).toBe(0);
    expect(await run.code).toBe(130);
    expect(boxes.size).toBe(0);
    expect(state('app').state).toBe('cancelled');
  });

  test('a second build waits its turn, and can be cancelled while it waits', async () => {
    fake.cfg.builds.runs_at_once = 1;
    await cli(['run', 'one', '--detach', '--', 'make']).code;
    await until(() => state('one').state === 'running');
    await cli(['run', 'two', '--detach', '--', 'make']).code;
    await until(() => state('two').note === 'waits for another build to end');
    expect(boxes.size).toBe(1);
    expect(await cli(['cancel', 'two']).code).toBe(0);
    await until(() => state('two').state === 'cancelled');
    expect(boxes.size).toBe(1);
    const listed = cli(['runs']);
    await listed.code;
    expect(listed.said.out).toContain('one  running');
  });

  test('success hands the file in from the agent’s own container', async () => {
    const key = 'a'.repeat(40);
    const run = cli(['run', 'app', '--key', key, '--file', 'out.apk', '--', 'make']);
    await until(() => running() !== undefined);
    finish(0);
    expect(await run.code).toBe(0);
    expect(execs).toEqual([
      ['docker', 'exec', '--workdir', '/workspace/app', 'agent-id', 'shared-build', 'put', key, 'out.apk'],
    ]);
  });

  test('a build that ends while the watcher looks at its job keeps its own end', async () => {
    await cli(['run', 'app', '--detach', '--', 'make']).code;
    await until(() => state('app').state === 'running');
    stop.abort();
    await ticks;
    const real = queue.getJob.bind(queue);
    spyOn(queue, 'getJob').mockImplementation(async (id) => {
      const job = await real(id);
      if (running()) finish(0);
      for (let i = 0; i < 300 && (await job?.getState()) !== 'completed'; i++) await Bun.sleep(10);
      return job;
    });
    await tick(Date.now() + 86_400_000);
    expect(state('app')).toMatchObject({ state: 'succeeded', exit: 0 });
  });

  test('off, or a firewall that does not name the job: said with its own code, nothing started', async () => {
    fake.cfg.builds.runs = false;
    writeFileSync(join(home(), '.local/state/agent-builds/host.json'), '{"at":0,"enabled":false,"tools":[]}');
    const off = cli(['run', 'app', '--', 'make']);
    expect(await off.code).toBe(5);
    expect(off.said.err).toContain('run the command yourself');
    expect(boxes.size).toBe(0);
  });

  test('a folder outside the mounts is refused', async () => {
    const got = runsCli(['run', 'app', '--', 'make'], {
      cwd: '/etc',
      env: {},
      home: home(),
      out: () => undefined,
      err: () => undefined,
      pollMs: 10,
    });
    expect(await got).toBe(1);
    expect(boxes.size).toBe(0);
  });

  test('the Jobs page’s cancel reaches it', async () => {
    await cli(['run', 'app', '--detach', '--', 'make']).code;
    await until(() => state('app').state === 'running');
    const [job] = await queue.getJobs(['active']);
    await jobsApi([queue], [buildRunJob]).act({ queue: BUILDS_QUEUE, id: job?.id ?? '', action: 'cancel', by: 'sara' });
    await until(() => state('app').state === 'cancelled' && boxes.size === 0);
  });
});
