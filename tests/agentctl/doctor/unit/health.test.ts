// Ported from cli/tests/test_health.py: agent readiness, doctor's health and core checks, and companion stacks.
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as config from '#agentctl/src/utils/config.ts';
import type { StackKind } from '#agentctl/src/features/stacks/utils/coolify.ts';
import * as deploy from '#agentctl/src/features/stacks/utils/deploy.ts';
import * as doctor from '#agentctl/src/features/doctor/command.ts';
import * as health from '#agentctl/src/features/stacks/utils/health.ts';
import * as render from '#agentctl/src/features/stacks/utils/render.ts';
import * as template from '#agentctl/src/features/companions/utils/template.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { Failed, OUT, Plan } from '#agentctl/src/utils/util.ts';
import { at, companion, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

afterEach(() => {
  mock.restore();
  quiet();
});

function stateJson(status = 'running', healthStatus: string | null = 'healthy', output = '', exitCode = 0): string {
  const st: Record<string, unknown> = { Status: status, ExitCode: exitCode };
  if (healthStatus) st['Health'] = { Status: healthStatus, Log: output ? [{ Output: output }] : [] };
  return JSON.stringify(st);
}

// Docker as seen through deploy.containers and `docker inspect`: agents' containers are `c-<stack>`, core's `c-<service>`.
function docker(inspect: (id: string) => string, ids: (stack: string) => string[] = (s) => [`c-${s}`]): void {
  spyOn(deploy, 'containers').mockImplementation((_c, stack, service) =>
    stack.startsWith('agentlab-agent-') || !service ? ids(stack) : [`c-${service}`],
  );
  spyOn(util, 'run').mockImplementation((cmd) => [0, inspect(cmd.at(-1) ?? '')]);
}

describe('State', () => {
  const cfg = resolve();
  const sara = cfg.agents[0] as config.AgentCfg;
  const state = (ids: string[], inspect = ''): [string, string] => {
    docker(
      () => inspect,
      () => ids,
    );
    return health.state(cfg, sara);
  };

  test('healthy, starting, unhealthy', () => {
    expect(state(['c1'], stateJson())).toEqual(['healthy', '']);
    expect(state(['c1'], stateJson('running', 'starting'))[0]).toBe('starting');
    expect(state(['c1'], stateJson('running', 'unhealthy', 'curl: (7) Failed to connect\n'))).toEqual([
      'unhealthy',
      'curl: (7) Failed to connect',
    ]);
  });

  test('created during a rollout is starting', () => {
    expect(state(['c1'], stateJson('created', null))[0]).toBe('starting');
    expect(state(['c1'], stateJson('restarting', null))[0]).toBe('starting');
    const failed = '{"Status": "created", "ExitCode": 0, "Error": "port is already allocated"}';
    expect(state(['c1'], failed)).toEqual(['exited', 'port is already allocated']);
  });

  test('exited and missing', () => {
    expect(state(['c1'], stateJson('exited', 'healthy', '', 137))).toEqual(['exited', 'exited (exit 137)']);
    expect(state([])).toEqual(['missing', 'no container']);
  });
});

describe('WaitReady', () => {
  type Poll = Record<string, string>; // agent id -> its `docker inspect` State, or '' for no container
  const healthy = stateJson();
  const starting = stateJson('running', 'starting', 'still installing');
  const unhealthy = stateJson('running', 'unhealthy', 'T3 not answering yet');

  // One poll per entry of `sequence` (the last repeats); [seconds waited, what it said, its error or ''].
  async function poll(sequence: Poll[], timeoutS: number): Promise<[number, string, string]> {
    let now = 0;
    let at = 0;
    const current = (): Poll => sequence[Math.min(at, sequence.length - 1)] ?? {};
    docker(
      (cid) => current()[cid.replace('c-agentlab-agent-', '')] ?? '',
      (stack) => (current()[stack.replace('agentlab-agent-', '')] ? [`c-${stack}`] : []),
    );
    const sleep = (s: number): Promise<void> => {
      now += s;
      at++;
      return Promise.resolve();
    };
    try {
      await health.waitReady(resolve(), timeoutS, sleep, () => now);
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      return [now, OUT.messages.join(' | '), error.message];
    }
    return [now, OUT.messages.join(' | '), ''];
  }

  async function wait(sequence: Poll[]): Promise<string> {
    const [, said, error] = await poll(sequence, 600);
    expect(error).toBe('');
    return said;
  }

  async function fails(sequence: Poll[], timeoutS = 600): Promise<[number, string]> {
    const [now, , error] = await poll(sequence, timeoutS);
    expect(error).not.toBe('');
    return [now, error];
  }

  test('returns once everyone answers', async () => {
    const start = { sara: starting, omar: healthy };
    const out = await wait([start, start, { sara: healthy, omar: healthy }]);
    expect(out).toContain('waiting for sara');
  });

  test('a slow first start that looks unhealthy still gets its time', async () => {
    const slow = { sara: unhealthy, omar: healthy };
    await wait([slow, slow, { sara: healthy, omar: healthy }]);
  });

  test('names the agent that never comes up', async () => {
    const [, message] = await fails([{ sara: starting, omar: healthy }], 60);
    expect(message).toContain('sara: starting (still installing)');
    expect(message).not.toContain('omar');
  });

  test('a container missing mid-rollout gets time to appear', async () => {
    const gone = { sara: '', omar: healthy };
    const back = { sara: stateJson('created', null), omar: healthy };
    await wait([gone, gone, back, { sara: healthy, omar: healthy }]);
  });

  test('a container that never appears fails after the grace', async () => {
    const [now, message] = await fails([{ sara: '', omar: healthy }]);
    expect(now).toBeGreaterThanOrEqual(health.MISSING_GRACE_S);
    expect(message).not.toContain('restart');
  });

  test('a gone container fails at once', async () => {
    const [now, message] = await fails([{ sara: stateJson('exited', null, '', 1), omar: healthy }]);
    expect(now).toBe(0);
    expect(message).toContain('sara: exited');
  });
});

describe('DoctorCheck', () => {
  const checks = (states: Record<string, string>): Record<string, health.Check> => {
    docker((cid) => states[cid.replace('c-agentlab-agent-', '')] ?? '');
    const c = new health.Checks();
    health.checks(resolve(), c);
    return Object.fromEntries(c.items.map((i) => [i.id, i]));
  };

  test('ok, warning, error', () => {
    const items = checks({
      sara: stateJson('running', 'starting'),
      omar: stateJson('running', 'unhealthy', 'T3 not answering'),
    });
    expect(items['agent-health-sara']?.severity).toBe('warning');
    expect(items['agent-health-sara']?.message).toContain('still starting');
    expect(items['agent-health-omar']?.severity).toBe('error');
    expect(items['agent-health-omar']?.message).toContain('T3 not answering');
    expect(checks({ sara: stateJson(), omar: stateJson() })['agent-health-sara']?.ok).toBe(true);
  });
});

describe('DoctorStacks', () => {
  test('a companion waiting for its owner to set it up is a warning, not a failure', () => {
    const cfg = resolve();
    const sara = cfg.agents[0] as config.AgentCfg;
    cfg.companions = [{ ...companion('digest'), display_name: 'Digest' }, companion('sherlock')];
    const status: Record<string, Record<string, unknown>> = {
      digest: {
        state: 'not configured',
        error: 'not configured: missing owner.txt, bot-token.txt (add them on the hub, then restart)',
      },
      sherlock: { state: 'failed', error: 'boom' },
    };
    spyOn(render, 'stacks').mockReturnValue(
      new Map(
        Object.keys(status).map((n): [string, [StackKind, string]] => [`agentlab-companion-${n}`, ['companion', n]]),
      ),
    );
    spyOn(deploy, 'containers').mockImplementation((_c, _s, _service, allStates) => (allStates ? ['c1'] : []));
    spyOn(util, 'run').mockReturnValue([0, '/x']);
    spyOn(template, 'status').mockImplementation((_c, comp) => status[comp.name] ?? null);
    const c = new health.Checks();
    doctor.stacks(cfg, c);
    const items = Object.fromEntries(c.items.map((i) => [i.id, i]));
    const digest = items['stack-agentlab-companion-digest'];
    const sherlock = items['stack-agentlab-companion-sherlock'];
    expect(digest?.severity).toBe('warning');
    expect(digest?.message).toBe(
      `digest companion (${sara.owner}) is not configured: missing owner.txt, bot-token.txt`,
    );
    expect(digest?.fix).toBe(`${sara.owner} adds them on the hub (Companions → Digest), then restarts it`);
    expect([sherlock?.severity, sherlock?.fix]).toEqual(['error', 'agentctl apply']); // really down
  });
});

describe('CoreChecks', () => {
  const checks = (states: Record<string, string>): Record<string, health.Check> => {
    docker((cid) => states[cid] ?? stateJson('running', null));
    const c = new health.Checks();
    health.coreChecks(resolve(), c);
    return Object.fromEntries(c.items.map((i) => [i.id, i]));
  };

  test("a created edge is an error with Docker's reason", () => {
    const items = checks({
      'c-edge': JSON.stringify({
        Status: 'created',
        ExitCode: 0,
        Error: 'Bind for 0.0.0.0:80 failed: port is already allocated',
      }),
    });
    expect(items['core-edge']?.severity).toBe('error');
    expect(items['core-edge']?.message).toContain('port is already allocated');
    expect(items['core-gate']?.ok).toBe(true);
  });

  test('running and healthy are ok, starting is a warning', () => {
    const items = checks({
      'c-gate': stateJson('running', 'healthy'),
      'c-hub': stateJson('running', 'starting'),
    });
    expect(items['core-gate']?.ok).toBe(true);
    expect(items['core-hub']?.severity).toBe('warning');
    expect(items['docket-docket']?.ok).toBe(true);
  });

  test('an unhealthy edge is an error, a healthy one ok', () => {
    expect(checks({ 'c-edge': stateJson('running', 'unhealthy') })['core-edge']?.severity).toBe('error');
    expect(checks({ 'c-edge': stateJson('running', 'healthy') })['core-edge']?.ok).toBe(true);
  });

  test("state reads Docker's error for a container that never started", () => {
    const st =
      '{"Status": "created", "Running": false, "Restarting": false, "ExitCode": 0, "Error": "port is already allocated"}';
    docker(() => st);
    expect(health.coreState(resolve(), 'edge')).toEqual(['created', 'port is already allocated']);
  });
});

describe('NetworkWait', () => {
  test('only Coolify agents wait for their own address', () => {
    for (const [mode, expectWait] of [
      ['compose', false],
      ['coolify', true],
    ] as const) {
      const cfg = resolve();
      cfg.deploy = mode;
      const sara = cfg.agents[0] as config.AgentCfg;
      const env = at(render.agent(cfg, sara), 'services', 'agent', 'environment') as Record<string, string>;
      expect(env['AGENTLAB_WAIT_NETWORK']).toBe(expectWait ? config.agentIp(sara) : '');
    }
  });
});

describe('PromptIsolation', () => {
  test('it isolates the agent right after it settles', async () => {
    const [tmp, done] = tempDir();
    const stack = 'agentlab-agent-sara';
    try {
      const cfg = resolve(undefined, { cluster__data: tmp });
      mkdirSync(deploy.stackFolder(cfg, stack), { recursive: true });
      writeFileSync(deploy.composeFile(cfg, stack), 'services:\n  agent:\n    image: x\n');
      const calls: unknown[] = [];
      spyOn(deploy, 'whyDeploy').mockReturnValue(new deploy.Reason('changed'));
      spyOn(deploy, 'settle').mockImplementation(() => {
        calls.push('settle');
        return Promise.resolve();
      });
      spyOn(deploy, 'isolate').mockImplementation((_cfg, _plan, agents) => {
        calls.push(['isolate', (agents ?? []).map((a) => a.id)]);
        return Promise.resolve();
      });
      const plan = new Plan(false);
      spyOn(plan, 'do').mockResolvedValue(undefined);
      await deploy.deploy(cfg, stack, 'agent', 'sara', plan);
      expect(calls).toEqual(['settle', ['isolate', ['sara']]]);
    } finally {
      deploy.DEPLOYED.delete(stack);
      done();
    }
  });
});
