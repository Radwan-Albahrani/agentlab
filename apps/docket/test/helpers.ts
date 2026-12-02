// A Docket service in memory for tests: its database, a clock that moves only when told, a cluster of three people
// (sara and omar own agents, ada is an admin), and a queue that records what would be queued.
import { expect } from 'bun:test';
import type { ClusterJson } from '@agentlab/cluster';
import type { JobView } from '@agentlab/contracts/jobs';
import { logger } from '@agentlab/log';
import type { PersonWho, AgentWho } from '../src/access.ts';
import { createBoard, setMember } from '../src/boards.ts';
import type { Ctx, JobInfo, Jobs } from '../src/ctx.ts';
import { openDb } from '../src/db/index.ts';
import type { DispatchData, NotifyData } from '../src/jobs/defs.ts';

export const SARA = 'sara@example.com';
export const OMAR = 'omar@example.com';
export const ADA = 'ada@example.com';

function agent(id: string, owner: string): ClusterJson['agents'][number] {
  return {
    id,
    owner,
    memory: '8g',
    cpus: 2,
    upstream: '',
    hostname: `agent-${id}`,
    image: '',
    publish: {},
    path: `/srv/agentlab/agents/${id}`,
    storage_unit: '',
    subnet: '10.70.1.0/24',
    pair_host: '',
    color: '',
  };
}

export function clusterOf(
  agents: [string, string][] = [
    ['sara', SARA],
    ['omar', OMAR],
  ],
  admins: string[] = [ADA],
): ClusterJson {
  return {
    name: 'test',
    domain: 'example.com',
    timezone: 'UTC',
    data: '/srv/agentlab',
    deploy: 'compose',
    isolation: 'sysbox',
    wsl_autostart: false,
    auth: {
      mode: 'tinyauth',
      ingress: 'public',
      admins,
      allow_domains: [],
      cloudflare: { team: '', audience: '', network: '', require_warp: false, https: false },
      tinyauth: { domain: 'auth.example.com' },
      hub_port: 0,
    },
    hub_domain: 'hub.example.com',
    publish_address: '',
    hub: { publish: 0, extra_stacks: [], extra_secrets: { folder: '', map: '', label: '' } },
    coolify_domain: '',
    pair_domain: '',
    agents: agents.map(([id, owner]) => agent(id, owner)),
    defaults: { memory: '8g', cpus: 2 },
    storage: {
      mode: 'shared',
      pool_size: '',
      pool_image: '',
      person_size: '',
      host_reserve: '',
      filesystem: 'btrfs',
    },
    limits: { total_memory: '', host_reserve: '', throttle: { agent_gb: 0, pool_gb: 0, io_psi_max: 0 } },
    android: { enabled: false, system_image: '' },
    backups: { enabled: false, keep_days: 7, time: '03:00' },
    companions: [],
    companion_policy: { self_service: true, max_per_agent: 3 },
    updates: { agentlab: 'off', time: '04:00', branch: 'main', agent_tools_hours: 6, wait_hours: 2, on_busy: 'defer' },
  };
}

// What the service queued, in order; mergeOk jobs wait in `merges` until `runMerges` or an undo.
export class RecordedJobs implements Jobs {
  readonly dispatched: DispatchData[] = [];
  readonly notified: NotifyData[] = [];
  readonly merges = new Map<string, { by: string; delayMs: number }>();
  readonly pushed: { board: string; issue: string }[] = [];
  readonly scheduled = new Map<string, boolean>();
  readonly failed: JobInfo[] = [];
  readonly retried: string[] = [];

  dispatch(data: DispatchData): Promise<void> {
    this.dispatched.push(data);
    return Promise.resolve();
  }
  notify(data: NotifyData): Promise<void> {
    this.notified.push(data);
    return Promise.resolve();
  }
  mergeOk(runId: string, by: string, delayMs: number): Promise<void> {
    this.merges.set(runId, { by, delayMs });
    return Promise.resolve();
  }
  undoMerge(runId: string): Promise<boolean> {
    return Promise.resolve(this.merges.delete(runId));
  }
  linearPush(board: string, issue: string): Promise<void> {
    this.pushed.push({ board, issue });
    return Promise.resolve();
  }
  linearSchedule(board: string, on: boolean): Promise<void> {
    this.scheduled.set(board, on);
    return Promise.resolve();
  }
  ofIssue(issue: string): Promise<JobView[]> {
    return Promise.resolve(this.failed.filter((j) => j.issue === issue).map((j) => j.view));
  }
  list(): Promise<JobInfo[]> {
    return Promise.resolve([...this.failed]);
  }
  find(id: string): Promise<JobInfo | undefined> {
    return Promise.resolve(this.failed.find((j) => j.view.id === id));
  }
  retry(id: string): Promise<boolean> {
    const known = this.failed.some((j) => j.view.id === id);
    if (known) this.retried.push(id);
    return Promise.resolve(known);
  }
  dismiss(id: string): Promise<boolean> {
    const at = this.failed.findIndex((j) => j.view.id === id);
    if (at >= 0) this.failed.splice(at, 1);
    return Promise.resolve(at >= 0);
  }
  failedFor(agents: string[]): Promise<number> {
    return Promise.resolve(this.failed.filter((j) => agents.includes(j.agent)).length);
  }

  calls(call: DispatchData['call']): DispatchData[] {
    return this.dispatched.filter((d) => d.call === call);
  }
}

export interface World {
  ctx: Ctx;
  jobs: RecordedJobs;
  clock: { now: number };
  tick: (ms?: number) => number;
  cluster: { value: ClusterJson };
}

export function world(cluster: ClusterJson = clusterOf()): World {
  const clock = { now: 1_780_000_000_000 };
  const jobs = new RecordedJobs();
  const holder = { value: cluster };
  const ctx: Ctx = {
    db: openDb(''),
    now: () => clock.now,
    cluster: () => holder.value,
    jobs,
    log: logger('docket-test'),
  };
  return {
    ctx,
    jobs,
    clock,
    cluster: holder,
    tick: (ms = 1000) => (clock.now += ms),
  };
}

// Asserts that `work` fails with a message containing `said` (bun's async matchers are typed as if synchronous).
export async function refused(work: Promise<unknown>, said: string): Promise<void> {
  const error: unknown = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error instanceof Error ? error.message : '').toContain(said);
}

export function person(email: string, admin = false): PersonWho {
  return { kind: 'person', email, admin };
}

export function agentWho(agent: string, owner: string, companion?: string): AgentWho {
  return companion ? { kind: 'agent', agent, owner, companion } : { kind: 'agent', agent, owner };
}

// A team board ENG that sara owns and omar is a member of.
export async function teamBoard(w: World, key = 'ENG') {
  const board = createBoard(w.ctx, person(SARA), 'team', key, 'Engineering');
  await setMember(w.ctx, person(SARA), board.id, OMAR, 'member');
  w.tick();
  return board;
}
