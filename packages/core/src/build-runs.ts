// Build runs: a long command the host runs in a container of its own beside the agent. The agent's `shared-build run`
// and the host's watcher talk through files under the agent's home; this is their shape and what both sides agree on.
import { z } from 'zod';
import { BUILD_KEY } from './build-rules.ts';

export const RUNS_DIR = '.local/state/agent-builds'; // under the agent's home
export const HOST_FILE = 'host.json'; // the host's heartbeat and settings
export const TOOLS_DIR = 'shims'; // apart from the rest, so the shim links follow only what changes here
export const TOOLS_FILE = 'tools'; // in it: one tool per line that is handed over by itself; empty or absent: none
export const IN_DIR = 'in'; // requests, one file each
export const ACK_DIR = 'ack'; // the host's answer to each request
export const STATE_DIR = 'runs'; // <name>.json, what the run is doing
export const LOG_DIR = 'logs'; // <id>.log, written by the job itself

export const HOME_IN_AGENT = '/home/agent';
export const BUILDS_QUEUE = 'host-builds'; // the host queue build runs are jobs of; a job's id starts `<agent>~`
export const RUN_LABEL = 'agentlab.build'; // the job's container: its id
export const RUN_AGENT_LABEL = 'agentlab.build.agent';
export const RUN_ENV = 'AGENTLAB_BUILD_JOB'; // set inside a job's container: the real tool runs there

export const RUN_SLOTS = 4; // fixed addresses in each agent's network, so the firewall rules hold for jobs too
export const jobIp = (subnet: string, slot: number): string => subnet.replace('.0/24', `.${4 + slot}`);

export const RUN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const RUN_EXIT = { ok: 0, error: 1, off: 5, cancelled: 130 } as const;
export const HOST_STALE_MS = 90_000; // a heartbeat older than this: the host is not answering
export const RUN_KEEP_MS = 7 * 24 * 3_600_000; // how long a finished run's state and log stay
export const QUEUED_PER_AGENT = 6;

const Env = z
  .record(
    z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
    z
      .string()
      .max(8192)
      .regex(/^[^\n\r]*$/),
  )
  .refine((e) => Object.keys(e).length <= 100 && JSON.stringify(e).length <= 64_000, 'too much environment');

export const RunRequest = z.object({
  name: z.string().regex(RUN_NAME),
  command: z.array(z.string().max(8192)).min(1).max(500),
  cwd: z.string().max(4096).startsWith('/'),
  memoryMb: z.number().int().min(64).optional(),
  key: z.string().regex(BUILD_KEY).optional(),
  file: z.string().max(4096).optional(),
  env: Env.default({}),
});
export type RunRequest = z.infer<typeof RunRequest>;

export const Ask = z.union([z.object({ run: RunRequest }), z.object({ cancel: z.string().regex(RUN_NAME) })]);
export type Ask = z.infer<typeof Ask>;

export const Ack = z.object({ id: z.string().optional(), error: z.string().optional() });
export type Ack = z.infer<typeof Ack>;

export const RUN_STATES = ['queued', 'waiting', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export const RunState = z.object({
  id: z.string(),
  name: z.string(),
  state: z.enum(RUN_STATES),
  command: z.string(),
  cwd: z.string(),
  createdMs: z.number(),
  startedMs: z.number().optional(),
  finishedMs: z.number().optional(),
  exit: z.number().int().optional(),
  note: z.string().optional(), // why it waits, was run again or failed
  memoryMb: z.number().optional(),
  limitMb: z.number(),
});
export type RunState = z.infer<typeof RunState>;
export const runOver = (s: Pick<RunState, 'state'>): boolean =>
  s.state === 'succeeded' || s.state === 'failed' || s.state === 'cancelled';

export const HostInfo = z.object({
  at: z.number(),
  enabled: z.boolean(),
  tools: z.array(z.string()),
});
export type HostInfo = z.infer<typeof HostInfo>;
