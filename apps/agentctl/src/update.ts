// `agentctl update`: fast-forward pull, host packages added since the install, images, apply, then wait for busy
// agents ([updates] on_busy).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as apply from './apply.ts';
import type { AgentCfg, Cluster } from './config.ts';
import type * as convert from './convert.ts';
import type { StackKind } from './coolify.ts';
import * as deploy from './deploy.ts';
import * as deps from './deps.ts';
import * as health from './health.ts';
import * as images from './images.ts';
import * as install from './install.ts';
import * as lock from './lock.ts';
import * as pins from './pins.ts';
import { machine, moveTo, stateOf } from './machine.ts';
import * as overlay from './overlay.ts';
import * as privileges from './privileges.ts';
import * as render from './render.ts';
import * as rollout from './rollout.ts';
import type * as template from './template.ts';
import {
  CHECKOUT,
  clock,
  Failed,
  g,
  isFile,
  LAUNCHER,
  loadObject,
  needRoot,
  Plan,
  run,
  say,
  type Sleep,
  stamp,
  warn,
  writeJson,
} from './util.ts';

export const CHECK_EVERY_S = 300;

export type Outcome = 'ok' | 'deferred' | 'failed'; // failed: an exception; deferred: an agent still waits for its update
export type OnBusy = 'defer' | 'resume';
export type AgentStep = 'pending' | 'updated' | 'resumed' | 'deferred';

// An agent's step while an update waits for it (waitForAgents):
//   pending   apply left it out because a T3 turn was running     updated   it went idle, so it was deployed
//   resumed   still busy at the deadline, restarted anyway (on_busy = 'resume'; T3 resumes its cut-off turns)
//   deferred  still busy at the deadline: its update waits for the next run
export const STEP = machine<AgentStep>('agent update', {
  pending: ['updated', 'resumed', 'deferred'],
  updated: [],
  resumed: [],
  deferred: [],
});

// state/update.json: the last update's outcome (a failed one carries only at, scheduled, result, error, commit).
export interface UpdateRecord {
  at?: string;
  scheduled?: boolean;
  result?: Outcome;
  error?: string;
  commit_from?: string;
  commit?: string;
  agents_updated?: string[];
  agents_deferred?: string[];
  chats_resumed?: Record<string, string[]>;
  companion_templates?: Record<string, template.Result>;
  conversions?: convert.Launch[]; // error names those that did not start
}

// Where each pending agent ended up: updated (idle, or restarted anyway), deferred, and the chats cut off.
export interface Waited {
  updated: string[];
  deferred: string[];
  resumed: Record<string, string[]>;
}

export function statePath(cfg: Cluster): string {
  return join(cfg.data, 'state', 'update.json');
}

export function last(cfg: Cluster): UpdateRecord {
  return loadObject(statePath(cfg));
}

export function record(cfg: Cluster, result: UpdateRecord): UpdateRecord {
  const out = { ...result, at: stamp() };
  writeJson(statePath(cfg), out, 2);
  return out;
}

export function git(args: string[], check = true): [number, string] {
  return run(['git', '-C', CHECKOUT, ...args], { check });
}

export function head(): string {
  return git(['rev-parse', '--short', 'HEAD'])[1].trim();
}

// Fast-forward the checkout to origin/<branch>: [from, to].
export function pull(branch: string): [string, string] {
  if (git(['rev-parse', '--is-inside-work-tree'], false)[0]) {
    throw new Failed(
      `${CHECKOUT} is not a git checkout: clone the repo there (git clone <url> ${CHECKOUT}) to update it`,
    );
  }
  const before = head();
  git(['fetch', '--quiet', 'origin', branch]);
  const changed = git(['diff', '--name-only', 'HEAD'])[1]
    .split('\n')
    .filter((p) => p.trim());
  if (changed.length && git(['diff', '--quiet', `origin/${branch}`, '--', ...changed], false)[0]) {
    const files = changed.join(' ');
    throw new Failed(
      `${CHECKOUT} has local changes origin/${branch} does not have (${files}); update never overwrites them: keep ` +
        `them aside with \`git -C ${CHECKOUT} stash\`, or drop them with \`git -C ${CHECKOUT} checkout -- ${files}\``,
    );
  }
  if (changed.length) {
    // a hotfix that upstream now carries word for word: the pull brings it back
    git(['checkout', 'HEAD', '--', ...changed]);
    say(`  dropped local changes origin/${branch} already has: ${changed.join(', ')}`);
  }
  if (git(['merge-base', '--is-ancestor', 'HEAD', `origin/${branch}`], false)[0]) {
    throw new Failed(
      `${CHECKOUT} has commits that origin/${branch} does not: it cannot fast-forward, so nothing changed`,
    );
  }
  git(['merge', '--ff-only', '--quiet', `origin/${branch}`]);
  return [before, head()];
}

// [[run id, thread id]] of T3 turns without a finished status, as the agent reports them; none when it is stopped or
// can't answer.
export function inflight(cfg: Cluster, agent: AgentCfg): [string, string][] {
  const got = deploy.askT3(cfg, agent, 'inflight');
  if (!Array.isArray(got)) return [];
  const out: [string, string][] = [];
  for (const row of got as unknown[]) {
    if (!Array.isArray(row) || row.length !== 2) return []; // garbage
    const [runId, threadId] = row as unknown[];
    if (typeof runId !== 'string' || typeof threadId !== 'string') return [];
    out.push([runId, threadId]);
  }
  return out;
}

// Restart a busy agent anyway (T3 resumes the cut-off turns itself): the chats that were mid-turn.
export async function resume(
  cfg: Cluster,
  agent: AgentCfg,
  kind: StackKind,
  key: string | null,
  plan: Plan,
): Promise<string[]> {
  const running = [...new Set(inflight(cfg, agent).map(([, thread]) => thread))].sort();
  await rollout.deployStack(cfg, `agentlab-agent-${agent.id}`, kind, key, plan, true);
  return running;
}

// Agents apply left out because a T3 turn was running: a newer image, or a changed file, not live yet.
export function pendingAgents(cfg: Cluster): AgentCfg[] {
  const out: AgentCfg[] = [];
  for (const a of cfg.agents) {
    const stack = `agentlab-agent-${a.id}`;
    const path = deploy.composeFile(cfg, stack);
    if (!isFile(path) || deploy.deployedThisRun(stack)) continue;
    const text = readFileSync(path, 'utf8');
    if (deploy.changedSinceDeploy(cfg, stack, text) || deploy.staleImages(cfg, stack).length) out.push(a);
  }
  return out;
}

// Update each pending agent as soon as it's idle, for up to waitHours; then defer or resume the rest.
export async function waitForAgents(
  cfg: Cluster,
  plan: Plan,
  waitHours: number,
  onBusy: OnBusy,
  sleep: Sleep = clock.sleep,
  now: () => number = clock.now,
): Promise<Waited> {
  const stacks = render.stacks(cfg);
  const agents = pendingAgents(cfg);
  const step = new Map<string, AgentStep>(agents.map((a) => [a.id, stateOf(STEP, 'pending')]));
  const went: string[] = []; // updated or resumed, in the order they went
  const resumed: Record<string, string[]> = {};
  const deadline = now() + waitHours * 3600;
  const pending = (): AgentCfg[] => agents.filter((a) => step.get(a.id) === 'pending');
  const kindOf = (a: AgentCfg): [StackKind, string | null] => {
    const got = stacks.get(`agentlab-agent-${a.id}`);
    if (!got) throw new Failed(`no stack for agent ${a.id}`);
    return got;
  };

  while (pending().length) {
    for (const a of pending()) {
      if (!deploy.agentBusy(cfg, a)) {
        say(`  ${a.id} is idle: updating it`);
        const [kind, key] = kindOf(a);
        await rollout.deployStack(cfg, `agentlab-agent-${a.id}`, kind, key, plan, true);
        step.set(a.id, moveTo(STEP, step.get(a.id), 'updated'));
        went.push(a.id);
      }
    }
    if (!pending().length || now() >= deadline) break;
    say(
      `  waiting for ${pending()
        .map((a) => a.id)
        .join(', ')} (a T3 turn is running); next check in 5 min`,
    );
    await sleep(CHECK_EVERY_S);
  }
  for (const a of pending()) {
    if (onBusy === 'resume') {
      const waited = waitHours ? `still busy after ${g(waitHours)} h` : 'busy';
      say(`  ${a.id} ${waited}: restarting it (T3 resumes its turns)`);
      const [kind, key] = kindOf(a);
      resumed[a.id] = await resume(cfg, a, kind, key, plan);
      step.set(a.id, moveTo(STEP, step.get(a.id), 'resumed'));
      went.push(a.id);
    } else {
      say(`  ${a.id} still busy after ${g(waitHours)} h: its update waits for the next run`);
      step.set(a.id, moveTo(STEP, step.get(a.id), 'deferred'));
    }
  }
  if (went.length) await deploy.isolate(cfg, plan);
  return {
    updated: went,
    deferred: [...step].filter(([, s]) => s === 'deferred').map(([id]) => id),
    resumed,
  };
}

// What the next release would take from the accepted dependency upgrades, onto the checkout's HEAD as it is (no
// fetch): read only, for `agentctl update --dry-run`.
export function preview(cfg: Cluster): { deps: string[] } {
  const dir = join(deps.dir(cfg), 'overlay');
  const got = overlay.read(dir);
  const show = (rel: string): string | undefined => {
    const p = Bun.spawnSync(['git', '-C', CHECKOUT, 'show', `HEAD:${rel}`], { stdout: 'pipe', stderr: 'ignore' });
    return p.success ? p.stdout.toString() : undefined;
  };
  let lines: string[];
  if (!got) lines = ['deps: no accepted upgrades'];
  else if (got.baseLock !== overlay.lockHash(show('bun.lock') ?? '')) lines = [overlay.STALE];
  else lines = overlay.changes(got, show, dir);
  if (!lines.length) lines = ['deps: the accepted upgrades change nothing'];
  say(`  dry run: the release for ${head()} would take (nothing pulled, built or deployed)`);
  for (const l of lines) say(`  ${l}`);
  return { deps: lines };
}

// Run this same command again on the code just pulled: the launcher builds its release first.
export function rerun(argv: string[]): never {
  lock.letGo();
  return privileges.exec([LAUNCHER, ...argv, '--pulled']);
}

export interface UpdateOptions {
  scheduled?: boolean;
  pulled?: boolean;
  argv?: string[];
  resumeNow?: boolean;
}

export async function runUpdate(cfg: Cluster, configPath: string, opts: UpdateOptions = {}): Promise<UpdateRecord> {
  needRoot('agentctl update');
  const scheduled = opts.scheduled ?? false;
  const u = cfg.updates;
  let applied: apply.Applied;
  let waited: Waited;
  let frm: string;
  try {
    if (!opts.pulled) {
      const [before, after] = pull(u.branch);
      if (before !== after) {
        say(`  agentlab ${before} -> ${after}; continuing with the new code`);
        process.env['AGENTLAB_UPDATE_FROM'] = before;
        rerun(opts.argv ?? []);
      }
      say(`  agentlab ${after} is current`);
    }
    frm = process.env['AGENTLAB_UPDATE_FROM'] || head();
    const plan = new Plan(false);
    await install.basePackages(plan); // first: a failing image build leaves apply out
    pins.pruneRolledBack(cfg);
    const previous = images.keepPrevious(cfg); // the agent image a rollback goes back to
    if (images.local(cfg)) await rollout.build(cfg, plan, previous);
    else await images.pull(cfg, plan);
    try {
      applied = await apply.apply(cfg, configPath);
      const [waitHours, onBusy]: [number, OnBusy] = opts.resumeNow ? [0, 'resume'] : [u.wait_hours, u.on_busy];
      waited = await waitForAgents(cfg, plan, waitHours, onBusy);
      if (waited.updated.length) await health.waitReady(cfg);
    } catch (error) {
      if (!(error instanceof Failed) || !previous || !rollout.agentImageChanged(cfg)) throw error;
      const held = await rollout.rollBackAgentImage(cfg, plan, previous, error.message);
      const what = held.length ? `, holding ${held.join(', ')}` : '';
      throw new Failed(`${error.message}; rolled the agent image back to the one before${what}`);
    }
  } catch (error) {
    if (error instanceof Failed) {
      record(cfg, { scheduled, result: 'failed', error: error.message, commit: safeHead() });
    }
    throw error;
  }
  const result: Outcome = waited.deferred.length ? 'deferred' : 'ok';
  const stuck = applied.conversions.filter((c) => !c.started);
  const error = stuck.map((c) => `the ${c.disk} disk conversion did not start: ${c.why}`).join('; ');
  if (error) warn(error);
  return record(cfg, {
    scheduled,
    result,
    error,
    conversions: applied.conversions,
    commit_from: frm,
    commit: safeHead(),
    agents_updated: waited.updated,
    agents_deferred: waited.deferred,
    chats_resumed: waited.resumed,
    companion_templates: applied.companion_templates,
  });
}

function safeHead(): string {
  try {
    return head();
  } catch (error) {
    if (error instanceof Failed) return '';
    throw error;
  }
}
