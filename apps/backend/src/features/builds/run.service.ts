// One try after another of a build run: admitted by the throttle's broker, started in a container of its own, followed
// to its end, run again when the host stopped it. The job only follows, so a watcher restart goes back in line and finds
// the container still running.
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { jobIp, RUN_SLOTS, type RunState } from '@agentlab/core/build-runs';
import { idle } from '@agentlab/platform/queue';
import { spoolFiles } from '@agentlab/platform/requests/spool';
import { sha256Hex } from '@agentlab/platform/utils/hash';
import type { Job } from 'bullmq';
import { Context, Effect, Layer } from 'effect';
import type { Host } from '@/core/host-context.ts';
import { budgetRefusal } from '@/core/utils/disk-budget.ts';
import { POOL_CGROUP, scopeOf, throttleSpool, ThrottleSpoolService, usageOf } from '@/features/throttle/index.ts';
import {
  agentContainer,
  containerName,
  envFile,
  firewalled,
  folderRefusal,
  inspect,
  interruption,
  listed,
  runArgs,
  specOf,
  type Inspected,
} from './utils/run-container.ts';
import { askedFile, envPathOf, keptDir, short, spoolDir, writeState } from './utils/run-files.ts';
import { onCancel, type BuildRunData, type Outcome, type RunEnv } from './utils/run-job.ts';

const RERUNS = 2; // after the first try
const ADMIT_MAX_MS = 30 * 60_000; // then it starts anyway: the pool's cap still holds
const AGENT_WAIT_MS = 10 * 60_000; // for an agent being recreated, when something needs it
const BUILD_SIGNATURE = 'build run';

const bootId = (): string => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();

interface Runs {
  // follows the job's build to its end; a cancel or a stopping worker ends it early, through `idle`
  readonly run: (data: BuildRunData, job: Job) => Effect.Effect<Outcome, Error>;
}

export class BuildsRunService extends Context.Service<BuildsRunService, Runs>()('agentlab/builds/BuildsRunService') {
  static make(host: Host, env: RunEnv = {}): Runs {
    const poll = env.pollMs ?? 3000;
    const boot = env.boot ?? bootId;
    const spools = ThrottleSpoolService.make();
    const taken = new Map<string, { agent: string; slot: number }>(); // chosen, its container not listed yet
    let choosing: Promise<unknown> = Promise.resolve();

    const follow = (data: BuildRunData, job: Job): Effect.Effect<Outcome, Error> =>
      Effect.tryPromise({
        try: async () => {
          const id = job.id ?? '';
          const agent = host.cluster().agents.find((a) => a.id === data.agent);
          const home = join(agent?.path ?? '', 'home');
          const spool = spools.plainDir(spoolDir(host.paths));
          const ticket = sha256Hex(id, 12);
          const state: RunState = {
            id,
            name: data.name,
            state: 'queued',
            command: short(data.command),
            cwd: data.cwd,
            createdMs: job.timestamp,
            limitMb: data.memoryMb,
            ...(data.startedMs !== undefined && { startedMs: data.startedMs }),
          };
          let written = '';
          let told = '';
          const say = (patch: Partial<RunState>): void => {
            Object.assign(state, patch);
            // the job is active while it waits for its turn: the hub reads which from its progress
            const waits = state.state === 'waiting' ? (state.note ?? '') : '';
            if (waits !== told) {
              told = waits;
              void job.updateProgress(waits ? { waits } : {}).catch(() => undefined);
            }
            const text = JSON.stringify(state);
            if (!agent || text === written) return;
            written = text;
            writeState(home, state);
          };
          const save = async (patch: Partial<BuildRunData>): Promise<void> => {
            Object.assign(data, patch);
            await job.updateData(data);
          };
          const drop = async (): Promise<void> => {
            await host.run(['docker', 'rm', '--force', containerName(id)]);
          };
          const cleanUp = async (): Promise<void> => {
            await drop();
            taken.delete(id);
            if (existsSync(spoolDir(host.paths))) throttleSpool.done(spool, ticket, BUILD_SIGNATURE, null);
            rmSync(envPathOf(host.paths, id), { force: true });
            rmSync(askedFile(host.paths, id), { force: true });
          };
          const end = async (exit: number, note: string, handedIn = ''): Promise<Outcome> => {
            await cleanUp();
            const ok = exit === 0;
            say({
              state: ok ? 'succeeded' : 'failed',
              exit,
              finishedMs: Date.now(),
              note: [note, handedIn].filter(Boolean).join('; ') || undefined,
            });
            const said = note || (ok ? 'done' : `exit ${exit}`);
            host.events.record('build', `${data.agent}: build ${data.name}`, said, ok);
            return { exit, note };
          };
          // the next try, or the outcome once there is none left
          const again = async (why: string, exit: number): Promise<Outcome | undefined> => {
            await drop();
            if (data.tries > RERUNS) return end(exit || 1, `gave up after ${data.tries} tries: ${why}`);
            await save({ boot: undefined, why });
            say({ state: 'waiting', note: `${why}: it runs again` });
            return undefined;
          };

          // A free address of the agent's while fewer than `runs_at_once` builds are there; null: wait.
          const reserve = (): Promise<number | null> => {
            const next = choosing.then(async () => {
              const there = new Map((await listed(host.run)).map((c) => [c.id, c]));
              for (const [other, held] of taken) there.set(other, { id: other, ...held });
              there.delete(id);
              if (there.size >= host.cluster().builds.runs_at_once) return null;
              const used = new Set([...there.values()].filter((c) => c.agent === data.agent).map((c) => c.slot));
              const slot = [...Array.from({ length: RUN_SLOTS }).keys()].find((s) => !used.has(s));
              if (slot === undefined) return null;
              taken.set(id, { agent: data.agent, slot });
              return slot;
            });
            choosing = next.catch(() => undefined);
            return next;
          };

          const post = (): void => {
            mkdirSync(spoolDir(host.paths), { recursive: true });
            if (spool.exists(spoolFiles.job(ticket))) {
              const now = new Date();
              utimesSync(join(spoolDir(host.paths), spoolFiles.job(ticket)), now, now);
              return;
            }
            throttleSpool.post(spool, ticket, {
              signature: BUILD_SIGNATURE,
              tool: 'build',
              label: `Build ${data.name} · ${data.agent}`,
              created: job.timestamp,
              estimate_mb: data.memoryMb,
            });
          };

          // Until the container stops: its memory told to the broker and the agent.
          const watch = async (c: Inspected): Promise<Outcome | undefined> => {
            const started = data.startedMs ?? Date.now();
            for (;;) {
              const now = await inspect(host.run, containerName(id));
              if (now?.State.Status !== 'running') return undefined;
              if (!host.cluster().agents.some((a) => a.id === data.agent)) return end(1, 'this agent was removed');
              let memoryMb = 0;
              try {
                const cgroup = scopeOf(env.cgroups ?? POOL_CGROUP, c.Id);
                const read = (f: string): string => readFileSync(join(cgroup, f), 'utf8');
                [memoryMb] = usageOf(read('memory.stat'), read('memory.current'), read('memory.max'));
              } catch {
                // no cgroup to read: it just stopped, or a host without one
              }
              post();
              throttleSpool.running(spool, ticket, memoryMb, 0, Date.now() - started);
              say({ state: 'running', memoryMb, note: data.why ? `run again: ${data.why}` : undefined });
              await idle(poll);
            }
          };

          const admitted = async (): Promise<void> => {
            const asked = Date.now();
            post();
            while (!throttleSpool.answered(spool, ticket) && Date.now() - asked < ADMIT_MAX_MS) {
              // a broker that just started has not said it is alive yet
              if (!throttleSpool.brokerAlive(spool, Date.now()) && Date.now() - asked > poll * 3) return;
              const held = throttleSpool.heldBy(spool, ticket);
              say({ state: 'waiting', note: held ? `waits for ${held}` : 'waits for room' });
              await idle(poll);
              post();
            }
          };

          // Starts a try; undefined while it waits or once it runs.
          const start = async (): Promise<Outcome | undefined> => {
            if (!agent) return end(1, 'this agent is gone');
            if (!data.spec) {
              const own = await agentContainer(host.run, home);
              if (!own) {
                if (Date.now() - job.timestamp > AGENT_WAIT_MS) return end(1, 'the agent is not running');
                say({ state: 'waiting', note: 'waits for the agent to run' });
                await idle(poll);
                return undefined;
              }
              const asked = existsSync(askedFile(host.paths, id))
                ? (JSON.parse(readFileSync(askedFile(host.paths, id), 'utf8')) as Record<string, string>)
                : {};
              mkdirSync(keptDir(host.paths), { recursive: true, mode: 0o700 });
              writeFileSync(envPathOf(host.paths, id), envFile(own.Config.Env ?? [], asked, id), { mode: 0o600 });
              await save({ spec: specOf(own) });
            }
            const spec = data.spec;
            if (!spec) return undefined;
            const refused = folderRefusal(spec, data.cwd) || budgetRefusal(host.store, 'This build');
            if (refused) return end(1, refused);
            const slot = await reserve();
            if (slot === null) {
              say({ state: 'waiting', note: 'waits for another build to end' });
              await idle(poll);
              return undefined;
            }
            try {
              if (!(await firewalled(host.run, jobIp(agent.subnet, slot))))
                return await end(1, 'the firewall does not cover build runs yet: `agentctl apply` sets it up');
              await admitted();
              await drop(); // a leftover of a try that never started
              const startedMs = data.startedMs ?? Date.now();
              await save({ boot: boot(), tries: data.tries + 1, startedMs });
              const cfg = host.cluster();
              const cpus = env.cpus ?? (cfg.builds.run_cpus || Math.max(2, Math.floor(availableParallelism() / 2)));
              const got = await host.run(
                runArgs({
                  id,
                  agent: data.agent,
                  subnet: agent.subnet,
                  slot,
                  spec,
                  command: data.command,
                  cwd: data.cwd,
                  memoryMb: data.memoryMb,
                  cpus: Math.min(cpus, availableParallelism()),
                  pids: cfg.limits.agent_pids,
                  envPath: envPathOf(host.paths, id),
                  attempt: data.tries,
                  why: data.why,
                }),
              );
              if (got.code !== 0) return await end(1, `docker could not start it: ${got.out.slice(-300)}`);
              say({ state: 'running', startedMs, note: data.why ? `run again: ${data.why}` : undefined });
              return undefined;
            } finally {
              taken.delete(id);
            }
          };

          // What `shared-build put` does, asked in the agent's own container, which holds the key for it.
          const handIn = async (): Promise<string> => {
            const { key, file } = data;
            if (!key || !file) return '';
            const asked = Date.now();
            let own = await agentContainer(host.run, home);
            while (!own && Date.now() - asked < AGENT_WAIT_MS) {
              say({ note: 'built; waits for the agent to hand the file in' });
              await idle(poll);
              own = await agentContainer(host.run, home);
            }
            if (!own) return 'not handed in: the agent is not running';
            const put = ['docker', 'exec', '--workdir', data.cwd, own.Id, 'shared-build', 'put', key, file];
            const got = await host.run(put, { timeoutMs: 30 * 60_000 });
            return got.code === 0 ? 'handed in as a shared build' : `not handed in: ${got.out.slice(-200)}`;
          };

          const step = async (): Promise<Outcome | undefined> => {
            const c = await inspect(host.run, containerName(id));
            if (c?.State.Status === 'running') return watch(c);
            if (data.boot === undefined) return start();
            if (!c) return again('its container is gone', 137);
            const why = interruption(c.State, data.boot !== boot());
            if (why) return again(why, c.State.ExitCode);
            if (c.State.ExitCode === 0) return end(0, '', await handIn());
            return end(c.State.ExitCode || 1, '');
          };

          return onCancel(
            async () => {
              for (;;) {
                const done = await step();
                if (done) return done;
              }
            },
            async (why) => {
              await cleanUp();
              say({ state: 'cancelled', exit: 130, finishedMs: Date.now(), note: why });
            },
          );
        },
        // as thrown: the queue tells a cancel and a stopping worker apart by the error's class
        catch: (error) => error as Error,
      });

    return { run: follow };
  }

  static layer(host: Host, env: RunEnv = {}): Layer.Layer<BuildsRunService> {
    return Layer.sync(this, () => this.make(host, env));
  }
}
