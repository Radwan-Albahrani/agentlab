// Tuning for the heavy-job throttle; memory budgets are read live from the cgroups.
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';

export const POOL_HEADROOM_MB = 2048; // keeps admissions below the slice's MemoryHigh
export const AGENT_HEADROOM_MB = 1024; // room for the agent's own T3, chats and MCP servers
export const MEMORY_PRESSURE_MAX = 10; // PSI memory "some" avg10, %; swap in use alone isn't pressure
export const IO_PRESSURE_DEFAULT = 25; // PSI io "some" avg10, % (cluster.json limits.throttle.io_psi_max)
// PSI cpu "some" avg10, % (limits.throttle.cpu_psi_max): above it something waits for a CPU most of the time
export const CPU_PRESSURE_DEFAULT = 80;
export const ADMIT_GAP_MS = 10 * SECOND_MS; // PSI avg10 needs this long to show a new job's load
export const LIGHT_MB = 750; // a job that never needed more starts right away, whatever started just before it

export const MAX_WAIT_MS = 8 * MINUTE_MS; // then the job runs anyway, so agents' tool calls never time out
export const OTHERS_TURN_MS = 2 * MINUTE_MS; // after this long a job takes its turn among reviews' jobs
export const STALE_MS = 45 * SECOND_MS; // a job whose shim stopped reporting this long ago is gone
export const POLL_MS = 500;
export const ALIVE_EVERY_MS = 2 * SECOND_MS; // broker.alive is refreshed this often; the shim trusts it for BROKER_FRESH_MS (10 s)

export const UNTIMED_MS = MINUTE_MS; // how long a job never timed is taken to run
export const QUICK_MS = 15 * SECOND_MS; // a job that mostly ends within this waits only for memory
export const IDLE_CORES = 0.2; // a settled job using less is an open dev server or a watcher: nobody gives way to it
export const DEFAULT_CORES = 1; // what a job is taken to use until measured: a long wait costs more than one busy start
export const SETTLE_MS = 30 * SECOND_MS; // a job running longer than this counts for the cores it uses now
export const CORES_WINDOW_MS = 5 * SECOND_MS; // an agent's processor use is averaged over this

export const PEAK_HISTORY = 5;
export const PEAK_MARGIN = 1.15;
// first-run estimates, by tool
export const DEFAULT_MB: Readonly<Record<string, number>> = {
  npm: 1500,
  pnpm: 1500,
  yarn: 1500,
  bun: 1500,
  npx: 1500,
  bunx: 1500,
  pnpx: 1500,
  tsc: 1500,
  vitest: 2000,
  jest: 2000,
  mocha: 1000,
  playwright: 2500,
  next: 2500,
  vite: 1500,
  turbo: 2500,
  nx: 2500,
  webpack: 2000,
  cargo: 3000,
  go: 1500,
  make: 1500,
  gradle: 3000,
  mvn: 2500,
  pip: 800,
  pip3: 800,
  pytest: 1500,
  docker: 2500,
  emulator: 3000,
};
export const DEFAULT_OTHER_MB = 1500;

export const POOL_CGROUP = '/sys/fs/cgroup/agentlab.slice';
