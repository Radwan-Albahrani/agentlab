// A Docket service in memory for tests: its database, a clock that moves only when told, a cluster of three people
// (sara and omar own agents, ada is an admin), and a queue that records what would be queued.
import { expect } from 'bun:test';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { logger } from '@agentlab/platform/log';
import type { PersonWho, AgentWho } from '#docket/src/access.ts';
import { createBoard, setMember } from '#docket/src/boards.ts';
import type { Ctx } from '#docket/src/ctx.ts';
import { openDb } from '#docket/src/db/index.ts';
import { clusterOf, RecordedJobs } from './memory.ts';

export const SARA = 'sara@example.com';
export const OMAR = 'omar@example.com';
export const ADA = 'ada@example.com';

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
