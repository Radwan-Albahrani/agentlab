// What the watcher does for build runs, once a second: tells each agent whether they are on, takes its asks (run,
// cancel) from its home, and every half minute clears what no job follows any more.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ACK_DIR,
  Ask,
  HOST_FILE,
  IN_DIR,
  jobIp,
  LOG_DIR,
  QUEUED_PER_AGENT,
  RUN_KEEP_MS,
  runOver,
  RUNS_DIR,
  RunState,
  STATE_DIR,
  TOOLS_DIR,
  TOOLS_FILE,
  type Ack,
  type RunRequest,
} from '@agentlab/core/build-runs';
import { sizeOf } from '@agentlab/core/size-rules';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { add, cancelledJob, jobsApi } from '@agentlab/platform/queue';
import { errorText } from '@agentlab/platform/utils/text';
import type { Job, Queue } from 'bullmq';
import { Context, Effect, Layer } from 'effect';
import { agentsOf, type Host } from '@/core/host-context.ts';
import { agentContainer, containerName, firewalled, folderRefusal, listed, specOf } from './utils/run-container.ts';
import { askedFile, envPathOf, keptDir, short, writeState } from './utils/run-files.ts';
import { buildRunJob } from './utils/run-job.ts';

const BEAT_MS = 10_000;
const RECONCILE_MS = 30_000;
const DEFAULT_MB = 8192;
const MAX_ASKS = 8; // per agent and tick
const MAX_ASK_BYTES = 256 * 1024;

interface RunHost {
  readonly tick: (now?: number) => Effect.Effect<void, Error>;
}

export class BuildsHostService extends Context.Service<BuildsHostService, RunHost>()(
  'agentlab/builds/BuildsHostService',
) {
  static make(host: Host, queue: Queue): RunHost {
    const api = jobsApi([queue], [buildRunJob]);
    const beaten = new Map<string, { at: number; enabled: boolean }>();
    let reconciled = 0;

    const tick = (at?: number): Effect.Effect<void, Error> =>
      Effect.tryPromise({
        try: async () => {
          const now = at ?? Date.now();

          const active = async (agent: string, name?: string): Promise<Job[]> => {
            const jobs = await queue.getJobs(['waiting', 'delayed', 'active', 'prioritized']);
            const prefix = name === undefined ? `${agent}~` : `${agent}~${name}~`;
            const out: Job[] = [];
            for (const job of jobs) {
              const id = job.id ?? '';
              if (id.startsWith(prefix) && !(await cancelledJob(queue, id))) out.push(job);
            }
            return out;
          };

          const enabledFor = async (subnet: string): Promise<boolean> =>
            host.cluster().builds.runs && (await firewalled(host.run, jobIp(subnet, 0)));

          const start = async (agent: string, home: string, request: RunRequest): Promise<Ack> => {
            const cfg = host.cluster();
            const subnet = cfg.agents.find((a) => a.id === agent)?.subnet ?? '';
            if (!(await enabledFor(subnet))) return { error: 'build runs are off' };
            const [same] = await active(agent, request.name);
            if (same?.id) return { id: same.id };
            if ((await active(agent)).length >= QUEUED_PER_AGENT)
              return { error: `${QUEUED_PER_AGENT} builds wait already` };
            const own = await agentContainer(host.run, home);
            if (!own) return { error: 'your container was not found' };
            const refused = folderRefusal(specOf(own), request.cwd);
            if (refused) return { error: refused };
            const cap = Math.floor((sizeOf(cfg.builds.run_max_memory) ?? 0) / 2 ** 20);
            const memoryMb = Math.min(request.memoryMb ?? DEFAULT_MB, cap);
            const id = `${agent}~${request.name}~${Date.now().toString(36)}`;
            mkdirSync(keptDir(host.paths), { recursive: true, mode: 0o700 });
            writeFileSync(askedFile(host.paths, id), JSON.stringify(request.env), { mode: 0o600 });
            const { name, command, cwd, key, file } = request;
            writeState(home, {
              id,
              name,
              state: 'queued',
              command: short(command),
              cwd,
              createdMs: Date.now(),
              limitMb: memoryMb,
            });
            const data = { agent, name, command, cwd, memoryMb, ...(key && { key }), ...(file && { file }) };
            await add(queue, buildRunJob, data, { jobId: id });
            return { id };
          };

          const cancel = async (agent: string, name: string): Promise<Ack> => {
            const [job] = await active(agent, name);
            if (!job?.id) return { error: `no run "${name}" is under way` };
            await api.act({ queue: queue.name, id: job.id, action: 'cancel', by: agent });
            reconciled = 0; // one that never started is settled at once
            return { id: job.id };
          };

          const take = async (agent: string, home: string): Promise<void> => {
            using inbox = new SafeFolder(home, `${RUNS_DIR}/${IN_DIR}`, { create: true });
            for (const file of inbox.names('.json').slice(0, MAX_ASKS)) {
              const text = inbox.read(file, MAX_ASK_BYTES);
              inbox.remove(file); // it may hold a secret in its environment
              let ack: Ack;
              try {
                const ask = Ask.parse(JSON.parse(text ?? ''));
                ack = 'run' in ask ? await start(agent, home, ask.run) : await cancel(agent, ask.cancel);
              } catch (error) {
                ack = { error: errorText(error).slice(0, 300) };
              }
              using answers = new SafeFolder(home, `${RUNS_DIR}/${ACK_DIR}`, { create: true });
              answers.writeJsonFile(file, ack);
            }
          };

          const beat = async (agent: string, home: string, subnet: string): Promise<boolean> => {
            const last = beaten.get(agent);
            if (last && now - last.at < BEAT_MS) return last.enabled;
            const enabled = await enabledFor(subnet);
            const tools = enabled ? host.cluster().builds.run_tools : [];
            using folder = new SafeFolder(home, RUNS_DIR, { create: true });
            for (const sub of [IN_DIR, ACK_DIR, STATE_DIR, LOG_DIR]) folder.folder(sub, { create: true }).close();
            folder.writeJsonFile(HOST_FILE, { at: now, enabled, tools });
            using shims = folder.folder(TOOLS_DIR, { create: true });
            const list = tools.map((t) => `${t}\n`).join('');
            if (shims.read(TOOLS_FILE) !== list) shims.write(TOOLS_FILE, list); // shim-sync watches this folder
            beaten.set(agent, { at: now, enabled });
            return enabled;
          };

          // A run whose job is over without its handler saying so (cancelled before it started, lost), and old ones.
          const settle = async (agent: string, home: string): Promise<void> => {
            using folder = new SafeFolder(home, RUNS_DIR, { create: true });
            using states = folder.folder(STATE_DIR, { create: true });
            using logs = folder.folder(LOG_DIR, { create: true });
            using answers = folder.folder(ACK_DIR, { create: true });
            const kept = new Set<string>();
            for (const file of states.names('.json')) {
              const state = RunState.safeParse(states.readJson(file)).data;
              if (!state?.id.startsWith(`${agent}~`)) continue;
              if (runOver(state)) {
                if (now - (state.finishedMs ?? state.createdMs) < RUN_KEEP_MS) kept.add(`${state.id}.log`);
                else states.remove(file);
                continue;
              }
              kept.add(`${state.id}.log`);
              const cancelled = await cancelledJob(queue, state.id);
              const job = await queue.getJob(state.id);
              const jobState = job ? await job.getState() : undefined;
              if (!cancelled && jobState !== undefined && jobState !== 'failed' && jobState !== 'completed') continue;
              if (cancelled && jobState === 'active') continue; // its handler is stopping it
              const last = RunState.safeParse(states.readJson(file)).data; // its handler may have ended it meanwhile
              if (last?.id !== state.id || runOver(last)) continue;
              states.writeJsonFile(file, {
                ...last,
                state: cancelled ? 'cancelled' : 'failed',
                exit: cancelled ? 130 : 1,
                finishedMs: now,
                note: cancelled ? `cancelled by ${cancelled.by}` : (job?.failedReason ?? 'the host lost its job'),
              });
            }
            for (const file of logs.names('.log')) if (!kept.has(file)) logs.remove(file);
            for (const file of answers.names('.json'))
              if (now - answers.mtimeMs(file) > 3_600_000) answers.remove(file);
          };

          // Containers no job follows: cancelled or lost, or their agent is gone.
          const orphans = async (): Promise<void> => {
            for (const { id } of await listed(host.run)) {
              if (!(await cancelledJob(queue, id))) {
                const job = await queue.getJob(id);
                const state = job ? await job.getState() : undefined;
                if (state !== undefined && state !== 'failed' && state !== 'completed') continue;
              } else if ((await (await queue.getJob(id))?.getState()) === 'active') continue;
              await host.run(['docker', 'rm', '--force', containerName(id)]);
              rmSync(envPathOf(host.paths, id), { force: true });
            }
          };

          const reconcile = now - reconciled >= RECONCILE_MS;
          for (const agent of agentsOf(host)) {
            const home = join(agent.path, 'home');
            if (!existsSync(home)) continue;
            try {
              if (await beat(agent.id, home, agent.subnet)) await take(agent.id, home);
              else if (existsSync(join(home, RUNS_DIR, IN_DIR))) await take(agent.id, home); // answered "off"
              if (reconcile) await settle(agent.id, home);
            } catch (error) {
              host.log.warn(`build runs of ${agent.id}: ${errorText(error)}`); // one agent's folder never stops the others
            }
          }
          if (reconcile) {
            reconciled = now;
            await orphans();
          }
        },
        catch: (error) => error as Error,
      });

    return { tick };
  }

  static layer(host: Host, queue: Queue): Layer.Layer<BuildsHostService> {
    return Layer.sync(this, () => this.make(host, queue));
  }
}
