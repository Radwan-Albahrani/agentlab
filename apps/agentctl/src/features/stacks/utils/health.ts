// Agent readiness: each container's own health check, not just "running"; and the checks doctor reports (Checks).
import type { AgentCfg, Cluster } from '../../../utils/config.ts';
import * as deploy from './deploy.ts';
import * as render from './render.ts';
import { progress } from '../../../utils/steps.ts';
import { clock, Failed, isObject, run, say, str, type Sleep } from '../../../utils/util.ts';

export const READY_S = 20 * 60;
export const MISSING_GRACE_S = 120; // a Coolify rollout removes the old container before it creates the new one

export type AgentState = 'healthy' | 'starting' | 'unhealthy' | 'exited' | 'missing';
export type Severity = 'ok' | 'info' | 'warning' | 'error'; // 'ok' only on a passed check

export interface Check {
  id: string;
  ok: boolean;
  severity: Severity;
  message: string;
  fix: string;
}

export class Checks {
  readonly items: Check[] = [];

  add(id: string, ok: unknown, message: string, fix = '', severity: Severity = 'error'): void {
    this.items.push({ id, ok: Boolean(ok), severity: ok ? 'ok' : severity, message, fix: ok ? '' : fix });
  }

  // A check this user may not see (root-only files, nft, the Docker socket): a warning, not a failure.
  sudo(id: string, what: string): void {
    this.add(id, false, `not checked without root: ${what}`, 'run `sudo agentctl doctor` to include it', 'warning');
  }
}

function inspectState(id: string): Record<string, unknown> {
  const [rc, out] = run(['docker', 'inspect', '-f', '{{json .State}}', id], { check: false });
  if (rc !== 0) return {};
  try {
    const got: unknown = JSON.parse(out);
    return isObject(got) ? got : {};
  } catch {
    return {};
  }
}

function words(v: unknown): string {
  return (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v))
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

// [state, detail]: healthy, starting, unhealthy, exited or missing; detail is the last health-check output.
export function state(cfg: Cluster, agent: AgentCfg): [AgentState, string] {
  const ids = deploy.containers(cfg, `agentlab-agent-${agent.id}`, 'agent', true);
  const first = ids[0];
  if (!first) return ['missing', 'no container'];
  const st = inspectState(first);
  const status = st['Status'];
  const error = words(st['Error'] || '').slice(-300);
  if ((status === 'created' || status === 'restarting') && !error) {
    return ['starting', `${status} (Coolify or Docker is still bringing it up)`];
  }
  if (status !== 'running') {
    return [
      'exited',
      error || `${typeof status === 'string' && status ? status : 'unknown'} (exit ${str(st['ExitCode'] ?? '?')})`,
    ];
  }
  const health = isObject(st['Health']) ? st['Health'] : {};
  const log = Array.isArray(health['Log']) ? (health['Log'] as unknown[]) : [];
  const last = log.at(-1);
  const detail = isObject(last) ? words(last['Output'] ?? '').slice(-300) : '';
  const hs = health['Status'];
  return [(typeof hs === 'string' && hs ? hs : 'healthy') as AgentState, detail];
}

// Until every agent is healthy; fails naming each agent that isn't, and why.
export async function waitReady(
  cfg: Cluster,
  timeoutS = READY_S,
  sleep: Sleep = clock.sleep,
  now: () => number = clock.now,
): Promise<void> {
  const start = now();
  const deadline = start + timeoutS;
  let said: number | null = null;
  let waiting: [string, [AgentState, string]][] = [];
  const pause = 2; // a look is one local docker inspect: often, so a ready agent is seen as it is
  for (;;) {
    waiting = cfg.agents
      .map((a): [string, [AgentState, string]] => [a.id, state(cfg, a)])
      .filter(([, s]) => s[0] !== 'healthy');
    const first = waiting.map(([id]) => id).sort()[0];
    progress({ done: cfg.agents.length - waiting.length, total: cfg.agents.length, ...(first ? { item: first } : {}) });
    if (!waiting.length) return;
    const rolled = now() - start >= MISSING_GRACE_S;
    const stuck = waiting.filter(([, s]) => s[0] === 'exited' || (s[0] === 'missing' && rolled));
    if (stuck.length || now() >= deadline) break;
    if (said === null || now() - said >= 60) {
      say(
        `  waiting for ${waiting
          .map(([id]) => id)
          .sort()
          .join(', ')} to finish starting (a first start downloads their tools)`,
      );
      said = now();
    }
    await sleep(pause);
  }
  const lines = [...waiting]
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(([id, [s, detail]]) => `${id}: ${s}${detail ? ` (${detail})` : ''}`);
  const hint = waiting.every(([, [s]]) => s === 'unhealthy')
    ? 'a first start stuck on a download recovers with a restart'
    : 'see docker logs <agent container> and the error above';
  throw new Failed(`not every agent is ready: ${lines.join('; ')}. ${hint}`);
}

// [state, detail] of one agentlab-core (or Docket) service.
export function serviceState(cfg: Cluster, stack: string, service: string): [string, string] {
  const ids = deploy.containers(cfg, stack, service, true);
  const first = ids[0];
  if (!first) return ['missing', 'no container'];
  const st = inspectState(first);
  if (st['Status'] !== 'running' || st['Restarting']) {
    const status = st['Restarting'] ? 'restarting' : str(st['Status'] ?? 'unknown');
    return [status, words(st['Error'] || `exit ${str(st['ExitCode'] ?? '?')}`).slice(-300)];
  }
  const health = isObject(st['Health']) ? st['Health']['Status'] : undefined;
  return [typeof health === 'string' && health ? health : 'running', ''];
}

export function coreState(cfg: Cluster, service: string): [string, string] {
  return serviceState(cfg, 'agentlab-core', service);
}

export function coreChecks(cfg: Cluster, c: Checks): void {
  const stacks: [string, string, string[]][] = [
    ['core', 'agentlab-core', Object.keys(render.core(cfg).services)],
    ['docket', render.DOCKET_STACK, ['docket', 'queue']],
  ];
  for (const [label, stack, services] of stacks) {
    for (const service of services) {
      const [s, detail] = serviceState(cfg, stack, service);
      const ok = s === 'running' || s === 'healthy';
      c.add(
        `${label}-${service}`,
        ok,
        `${label} ${service} ${s}${detail ? `: ${detail}` : ''}`,
        'agentctl apply; if it stays down, docker logs on it',
        s === 'starting' ? 'warning' : 'error',
      );
    }
  }
}

export function checks(cfg: Cluster, c: Checks): void {
  for (const a of cfg.agents) {
    const [s, detail] = state(cfg, a);
    if (s === 'healthy') {
      c.add(`agent-health-${a.id}`, true, `${a.id} healthy`);
    } else if (s === 'starting') {
      c.add(
        `agent-health-${a.id}`,
        false,
        `${a.id} still starting (a first start downloads its tools)`,
        'wait a few minutes; if it stays starting, see its log (docker logs) and restart it',
        'warning',
      );
    } else {
      c.add(
        `agent-health-${a.id}`,
        false,
        `${a.id} ${s}${detail ? `: ${detail}` : ''}`,
        'see its log (docker logs), then agentctl apply',
      );
    }
  }
}
