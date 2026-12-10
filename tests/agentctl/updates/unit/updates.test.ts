// Ported from cli/tests/test_updates.py: [updates], image redeploys, asking T3, the pull, waiting for busy agents, the
// state machines, settling a deploy, Coolify's deployments and the update record.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { lstatSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as apply from '#agentctl/src/features/apply/command.ts';
import * as config from '#agentctl/src/core/config.ts';
import * as coolify from '#agentctl/src/features/stacks/utils/coolify.ts';
import type { StackKind } from '#agentctl/src/features/stacks/utils/coolify.ts';
import * as deploy from '#agentctl/src/features/stacks/utils/deploy.ts';
import * as images from '#agentctl/src/features/stacks/utils/images.ts';
import * as install from '#agentctl/src/features/setup/utils/install.ts';
import * as reload from '#agentctl/src/features/updates/utils/reload.ts';
import * as safe from '#agentctl/src/features/updates/utils/safeupdate.ts';
import * as storagegc from '#agentctl/src/features/safeguards/utils/storagegc.ts';
import * as machine from '#agentctl/src/core/utils/machine.ts';
import { IllegalStateError } from '#agentctl/src/core/utils/machine.ts';
import * as render from '#agentctl/src/features/stacks/utils/render.ts';
import * as update from '#agentctl/src/features/updates/command.ts';
import * as util from '#agentctl/src/core/util.ts';
import { CHECKOUT, Failed, OUT, Plan, TimeoutExpired } from '#agentctl/src/core/util.ts';
import { at, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';

const BASE = `
[cluster]
name = "test"
domain = "agents.example.com"
hub_domain = "agents-hub.example.com"
data = "{data}"
deploy = "compose"

[auth]
mode = "none"
admins = ["sara@example.com"]

[[agents]]
id = "sara"
owner = "sara@example.com"

[[agents]]
id = "omar"
owner = "omar@example.com"
`;

function resolve(data = '/srv/agentlab', extra = ''): config.Cluster {
  return config.resolve(Bun.TOML.parse(BASE.replace('{data}', data) + extra) as Record<string, unknown>);
}

function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof Failed || error instanceof IllegalStateError) return error.message;
    throw error;
  }
  throw new Error('it did not fail');
}

async function failureOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof Failed) return error.message;
    throw error;
  }
  throw new Error('it did not fail');
}

const SETTLED = new Set(['completed', 'cancelled', 'failed', 'interrupted', 'rolled_back']);

afterEach(() => {
  mock.restore();
  deploy.DEPLOYED.clear();
  quiet();
});

describe('Config', () => {
  test('defaults and the agent env', () => {
    const cfg = resolve();
    expect(cfg.updates.agentlab).toBe('off');
    expect(cfg.updates.on_busy).toBe('defer');
    const env = at(render.agent(cfg, cfg.agents[0] as config.AgentCfg), 'services', 'agent', 'environment') as Record<
      string,
      string
    >;
    expect([env['AGENTLAB_UPDATE_HOURS'], env['AGENTLAB_UPDATE_WAIT_HOURS'], env['AGENTLAB_ON_BUSY']]).toEqual([
      '6',
      '4',
      'defer',
    ]);
  });

  test('bad values are named', () => {
    const bad = '\n[updates]\nagentlab = "weekly"\ntime = "25:00"\non_busy = "kill"\nwait_hours = -1\n';
    const message = failure(() => resolve('/srv/agentlab', bad));
    for (const words of ['agentlab must be', 'time must be', 'on_busy must be', 'wait_hours must be']) {
      expect(message).toContain(words);
    }
  });
});

// One agent stack deployed from `text`, with Docker and each agent's T3 faked.
class Stack {
  readonly cfg: config.Cluster;
  readonly sara: config.AgentCfg;
  readonly omar: config.AgentCfg;
  readonly stack = 'agentlab-agent-sara';
  readonly text = 'services: {}\n';
  // the container runs sha256:running; the tag names this image now ('' when it cannot be read)
  imageNow = 'sha256:rebuilt';
  t3: Record<string, [string, string, string][]> = {}; // agent id -> its T3 runs [run id, thread id, status]

  constructor(data: string) {
    this.cfg = resolve(data);
    this.sara = this.cfg.agents[0] as config.AgentCfg;
    this.omar = this.cfg.agents[1] as config.AgentCfg;
    for (const stack of [this.stack, 'agentlab-agent-omar']) {
      mkdirSync(deploy.stackFolder(this.cfg, stack), { recursive: true });
      writeFileSync(deploy.composeFile(this.cfg, stack), this.text);
      deploy.markDeployed(this.cfg, stack, this.text);
    }
    spyOn(util, 'run').mockImplementation((cmd) => this.docker(cmd));
  }

  runs(agent: config.AgentCfg, rows: [string, string, string][]): void {
    this.t3[agent.id] = rows;
  }

  setStatus(agent: config.AgentCfg, status: string, where = 'running'): void {
    this.t3[agent.id] = (this.t3[agent.id] ?? []).map(([r, t, s]) => [r, t, s === where ? status : s]);
  }

  docker(cmd: string[]): [number, string] {
    if (cmd[0] === 'docker' && cmd[1] === 'ps') {
      // the container of a stack: c-<its compose project>
      return [0, `c-${(cmd[cmd.indexOf('--filter') + 1] ?? '').split('=').at(-1) ?? ''}`];
    }
    if (cmd[0] === 'docker' && cmd[1] === 'exec' && cmd.includes('curl')) {
      const id = (cmd[5] ?? '').replace('c-agentlab-agent-', '');
      const live = (this.t3[id] ?? []).filter(([, , s]) => !SETTLED.has(s)).map(([r, t]) => [r, t]);
      const body = cmd.at(-1)?.endsWith('/api/t3/busy') ? { busy: live.length > 0 } : { runs: live };
      return [0, `${JSON.stringify(body)}\n200`];
    }
    if (cmd[0] === 'docker' && cmd[1] === 'inspect') return [0, 'agentlab/agent:latest\tsha256:running'];
    if (cmd[0] === 'docker' && cmd[1] === 'image' && cmd[2] === 'inspect') {
      return this.imageNow ? [0, this.imageNow] : [1, 'Error response from daemon: No such image'];
    }
    return [0, ''];
  }

  why(text = this.text, force = false): [string, string] {
    const r = deploy.whyDeploy(this.cfg, this.stack, text, force);
    return [r.kind, r.detail];
  }
}

describe('ImageRedeploy', () => {
  let s: Stack;
  let done: () => void;
  beforeEach(() => {
    let d: string;
    [d, done] = tempDir();
    s = new Stack(d);
  });
  afterEach(() => {
    done();
  });

  test('a newer image redeploys an idle agent', () => {
    s.runs(s.sara, [['r1', 't1', 'completed']]);
    const why = deploy.whyDeploy(s.cfg, s.stack, s.text);
    expect([why.kind, why.detail]).toEqual(['newer', 'agentlab/agent:latest']);
    expect([why.deploys(), why.note(), why.skip()]).toEqual([true, ' (newer image: agentlab/agent:latest)', '']);
  });

  test('the same image changes nothing', () => {
    s.imageNow = 'sha256:running';
    const why = deploy.whyDeploy(s.cfg, s.stack, s.text);
    expect([why.kind, why.detail, why.deploys(), why.note(), why.skip()]).toEqual(['current', '', false, '', '']);
  });

  test('an image that cannot be read never counts as newer', () => {
    s.imageNow = '';
    expect(s.why()).toEqual(['current', '']);
  });

  test('never mid-turn unless forced', () => {
    s.runs(s.sara, [['r1', 't1', 'running']]);
    const why = deploy.whyDeploy(s.cfg, s.stack, s.text);
    expect([why.kind, why.detail, why.deploys()]).toEqual(['busy', 'sara', false]);
    expect(why.skip()).toBe('sara busy (a T3 turn is running); its new image goes live on the next apply');
    const forced = deploy.whyDeploy(s.cfg, s.stack, s.text, true);
    expect([forced.kind, forced.detail, forced.deploys(), forced.note()]).toEqual(['asked', '', true, '']);
  });

  test('a changed file or no containers deploys without a note', () => {
    s.runs(s.sara, []);
    expect(s.why(`${s.text}\n`)).toEqual(['changed', '']);
    // no containers: docker ps lists none (containers() is called inside deploy.ts, where a spy can't reach)
    spyOn(util, 'run').mockImplementation((cmd) => (cmd[1] === 'ps' ? [0, ''] : s.docker(cmd)));
    const why = deploy.whyDeploy(s.cfg, s.stack, s.text);
    expect([why.kind, why.detail, why.deploys(), why.note()]).toEqual(['stopped', '', true, '']);
  });

  test('a dry run plans it with the reason', async () => {
    quiet();
    s.runs(s.sara, []);
    await deploy.deploy(s.cfg, s.stack, 'agent', 'sara', new Plan(true));
    expect(OUT.changes[0]?.change).toBe(`deploy ${s.stack} (newer image: agentlab/agent:latest)`);
  });
});

describe('AskT3', () => {
  // the host asks the agent's Accounts app (curl in its container); it never opens the agent's database
  const cfg = resolve();
  const sara = cfg.agents[0] as config.AgentCfg;
  let calls: string[][];

  // the Accounts app's answer: its body and status, as curl prints them
  const said = (body: unknown, status = 200): string => `${JSON.stringify(body)}\n${status}`;

  function ask(opts: { running?: boolean; rc?: number; out?: string; timeout?: boolean } = {}): [boolean, unknown] {
    const { running = true, rc = 0, out = '', timeout = false } = opts;
    calls = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd);
      if (cmd[0] === 'docker' && cmd[1] === 'ps') return [0, running ? 'c1' : ''];
      if (timeout) throw new TimeoutExpired(`${cmd.join(' ')} timed out after 60 s`);
      return [rc, out];
    });
    return [deploy.agentBusy(cfg, sara), update.inflight(cfg, sara)];
  }

  test('asks the running container as the agent, of its Accounts app on loopback', () => {
    expect(ask({ out: said({ busy: true }) })).toEqual([true, []]);
    expect(calls[1]?.slice(0, 6)).toEqual(['docker', 'exec', '-i', '-u', 'agent', 'c1']);
    expect(calls[1]?.at(-1)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/t3\/busy$/);
    expect(calls[3]?.at(-1)).toEndWith('/api/t3/inflight');
    expect(calls[0]).toContain('label=com.docker.compose.service=agent');
    expect(ask({ out: said({ busy: false }) })).toEqual([false, []]);
    expect(
      ask({
        out: said({
          runs: [
            ['r1', 't1'],
            ['r2', 't1'],
          ],
        }),
      })[1],
    ).toEqual([
      ['r1', 't1'],
      ['r2', 't1'],
    ]);
  });

  test("the agent's key goes in on stdin, never in the command line", () => {
    ask({ out: said({ busy: false }) });
    expect(calls[1]?.join(' ')).not.toContain('x-agent-key');
  });

  test('a stopped agent has nothing in progress', () => {
    expect(ask({ running: false })).toEqual([false, []]);
    expect(calls).toHaveLength(2); // no exec
  });

  test('no answer counts as busy, with nothing known in flight', () => {
    expect(ask({ rc: 7, out: 'curl: (7) Failed to connect' })).toEqual([true, []]);
    expect(ask({ rc: 126, out: 'OCI runtime exec failed' })).toEqual([true, []]);
    expect(ask({ out: said({ error: 'T3 could not be reached' }, 503) })).toEqual([true, []]);
    expect(ask({ out: 'Traceback ...' })).toEqual([true, []]);
    expect(ask({ out: said({ busy: 1 }) })).toEqual([true, []]);
    expect(ask({ out: said({ runs: [['r1']] }) })).toEqual([true, []]);
    expect(ask({ timeout: true })).toEqual([true, []]);
  });
});

describe('Pull', () => {
  // git through a fake: `answers` by subcommand, [rc, out]; returns the subcommands run
  function fakeGit(answers: Record<string, [number, string]>, heads: string[] = []): string[] {
    const calls: string[] = [];
    spyOn(util, 'run').mockImplementation((cmd, opts) => {
      const sub = cmd[3] ?? '';
      calls.push(sub);
      if (sub === 'rev-parse' && cmd[4] === '--short') return [0, heads.shift() ?? ''];
      const [rc, out] = answers[sub] ?? [0, ''];
      if (rc && opts?.check !== false) throw new Failed(`git ${sub} failed`);
      return [rc, out];
    });
    return calls;
  }

  test('fast-forwards', () => {
    const calls = fakeGit({}, ['aaa', 'bbb']);
    expect(update.pull('main')).toEqual(['aaa', 'bbb']);
    expect(calls.at(-2)).toBe('merge');
  });

  // A clone whose origin has since committed `fixed` to render.ts, and `localChange` uncommitted in it; git runs
  // there instead of the checkout.
  function checkout(localChange: string): [string, () => void] {
    const [tmp, done] = tempDir();
    const origin = `${tmp}/origin`;
    const clone = `${tmp}/clone`;
    const me = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
    const git = (cwd: string, ...args: string[]): void => {
      const p = Bun.spawnSync(['git', '-C', cwd, ...me, ...args], { stdout: 'pipe', stderr: 'pipe' });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    };
    mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    writeFileSync(`${origin}/render.ts`, 'old\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-qm', 'one');
    git(tmp, 'clone', '-q', origin, clone);
    writeFileSync(`${origin}/render.ts`, 'fixed\n');
    git(origin, 'commit', '-qam', 'the fix');
    writeFileSync(`${clone}/render.ts`, localChange);
    const real = util.run;
    spyOn(util, 'run').mockImplementation((cmd, opts) =>
      real(
        cmd.map((part, i) => (i === 2 && part === CHECKOUT ? clone : part)),
        opts,
      ),
    );
    return [clone, done];
  }

  test('a local hotfix upstream now carries is dropped, and the pull goes on', () => {
    const [clone, done] = checkout('fixed\n');
    try {
      quiet();
      const [before, after] = update.pull('main');
      expect(before).not.toBe(after);
      expect(OUT.messages.join('\n')).toContain('dropped local changes origin/main already has: render.ts');
      expect(readFileSync(`${clone}/render.ts`, 'utf8')).toBe('fixed\n');
    } finally {
      done();
    }
  });

  test('refuses local changes upstream does not have, and names both ways out', () => {
    const [clone, done] = checkout('mine\n');
    try {
      const message = failure(() => update.pull('main'));
      expect(message).toContain('local changes origin/main does not have (render.ts)');
      expect(message).toContain(`git -C ${CHECKOUT} checkout -- render.ts`);
      expect(readFileSync(`${clone}/render.ts`, 'utf8')).toBe('mine\n'); // never overwritten
    } finally {
      done();
    }
  });

  test('refuses a diverged branch', () => {
    const calls = fakeGit({ 'merge-base': [1, ''] }, ['aaa']);
    expect(failure(() => update.pull('main'))).toContain('cannot fast-forward');
    expect(calls).not.toContain('merge');
  });

  test('refuses a copy that is not a checkout', () => {
    fakeGit({ 'rev-parse': [128, 'not a git repository'] });
    expect(failure(() => update.pull('main'))).toContain('not a git checkout');
  });
});

describe('Waiting', () => {
  let s: Stack;
  let done: () => void;
  let deployed: string[];
  let now: number;

  beforeEach(() => {
    let d: string;
    [d, done] = tempDir();
    s = new Stack(d);
    deployed = [];
    now = 1_000_000;
    spyOn(deploy, 'deploy').mockImplementation((_cfg, stack) => {
      deployed.push(stack);
      return Promise.resolve(true);
    });
    spyOn(deploy, 'isolate').mockResolvedValue(undefined);
  });
  afterEach(() => {
    done();
  });

  // The wait loop; `ticks(n)` runs at each 5-minute check.
  function wait(onBusy: update.OnBusy, ticks: (n: number) => void = () => undefined): Promise<update.Waited> {
    let n = 0;
    const sleep = (): Promise<void> => {
      n++;
      now += update.CHECK_EVERY_S;
      ticks(n);
      return Promise.resolve();
    };
    return update.waitForAgents(s.cfg, new Plan(false), 4, onBusy, sleep, () => now);
  }

  test('idle agents go at once, and busy ones as soon as they are idle', async () => {
    s.runs(s.sara, [['r1', 't1', 'completed']]);
    s.runs(s.omar, [['r2', 't2', 'running']]);
    const got = await wait('defer', (n) => {
      if (n === 3) s.setStatus(s.omar, 'completed');
    });
    expect(got.updated).toEqual(['sara', 'omar']);
    expect(deployed).toEqual(['agentlab-agent-sara', 'agentlab-agent-omar']);
    expect(got.deferred).toEqual([]);
  });

  test('still busy at the end is deferred', async () => {
    s.runs(s.sara, []);
    s.runs(s.omar, [['r2', 't2', 'running']]);
    expect(await wait('defer')).toEqual({ updated: ['sara'], deferred: ['omar'], resumed: {} });
    expect(now - 1_000_000).toBeGreaterThanOrEqual(4 * 3600);
    expect(deployed).not.toContain('agentlab-agent-omar');
  });

  test('resume restarts, and leaves the cut-off turns to T3', async () => {
    s.runs(s.sara, []);
    s.runs(s.omar, [
      ['r1', 't1', 'running'],
      ['r2', 't2', 'running'],
      ['r3', 't3', 'completed'],
      ['r4', 't1', 'running'],
    ]);
    expect(await wait('resume')).toEqual({ updated: ['sara', 'omar'], deferred: [], resumed: { omar: ['t1', 't2'] } });
    expect(deployed).toEqual(['agentlab-agent-sara', 'agentlab-agent-omar']);
  });

  test('resume now does not wait', async () => {
    s.runs(s.sara, []);
    s.runs(s.omar, [['r2', 't2', 'running']]);
    const slept: number[] = [];
    const got = await update.waitForAgents(
      s.cfg,
      new Plan(false),
      0,
      'resume',
      (x) => {
        slept.push(x);
        return Promise.resolve();
      },
      () => now,
    );
    expect([got.updated, got.deferred, slept]).toEqual([['sara', 'omar'], [], []]);
  });

  test('each agent leaves pending once', async () => {
    s.runs(s.sara, []);
    s.runs(s.omar, [['r2', 't2', 'running']]);
    const real = machine.moveTo;
    const moves: [unknown, unknown][] = [];
    spyOn(machine, 'moveTo').mockImplementation((m, state, to) => {
      moves.push([state, to]);
      return real(m, state, to);
    });
    await wait('defer');
    expect(moves).toEqual([
      ['pending', 'updated'],
      ['pending', 'deferred'],
    ]);
  });

  test('a step once taken is final', () => {
    for (const [old, to] of [
      ['updated', 'deferred'],
      ['deferred', 'resumed'],
      ['resumed', 'updated'],
      ['pending', 'pending'],
    ] as const) {
      expect(() => machine.moveTo(update.STEP, old, to)).toThrow(IllegalStateError);
    }
    expect(() => machine.stateOf(update.STEP, 'waiting')).toThrow(IllegalStateError);
    // every state a move leads to is named
    const unnamed: Record<string, string[]> = { a: ['b'] };
    expect(() => machine.machine('x', unnamed)).toThrow(IllegalStateError);
  });

  test('a stack apply deployed is not deployed again', async () => {
    deploy.DEPLOYED.add('agentlab-agent-sara');
    s.runs(s.sara, []);
    s.runs(s.omar, []);
    expect((await wait('defer')).updated).toEqual(['omar']);
    expect(deployed).toEqual(['agentlab-agent-omar']);
  });
});

describe('MachineTable', () => {
  // The Machine behaviour table, the same in host, cli and companion tests and tests/web/shared/unit/utils/machine.test.ts:
  // [state, new, what moveTo returns, or the IllegalStateError it raises ('' for any message)]
  const MOVES = { idle: ['running'], running: ['done', 'idle'], done: [] };
  const TABLE: [string, 'idle' | 'running' | 'done', string | null, string | null][] = [
    ['idle', 'running', 'running', null],
    ['running', 'idle', 'idle', null],
    ['idle', 'done', null, 'job: idle -> done'],
    ['done', 'running', null, 'job: done -> running'],
    ['lost', 'idle', null, ''],
  ];

  test('the machine behaviour table', () => {
    const m = machine.machine<'idle' | 'running' | 'done'>('job', MOVES as Record<'idle' | 'running' | 'done', []>);
    for (const [state, to, returns, error] of TABLE) {
      if (error === null) {
        expect(machine.moveTo(m, state, to)).toBe(returns as 'idle');
      } else {
        const message = failure(() => machine.moveTo(m, state, to));
        if (error) expect(message).toBe(error);
      }
    }
  });
});

const AGENT_TEXT = `# agentlab-agent-sara.
services:
  agent:
    image: agentlab/agent:latest
    labels:
      agentlab.rendered: "abc123"
  files:
    image: x
    labels:
      agentlab.rendered: "abc123"
`;

describe('Settle', () => {
  type Row = [name: string, state: string, status: string, service: string, rendered: string];
  let views: Row[][];
  let errors: Record<string, string>; // container name -> the error Docker recorded starting it
  let runs: Record<string, string>; // container name -> the image id it runs, when not the tag's current 'new'
  let refs: Record<string, string>; // container name -> the image it was made from, when not 'img:latest'
  let gone: Set<string>; // image tags removed from the host
  let have: Set<string>; // images the rendered file names that are on the host
  let pullable: boolean;
  let pulled: string[];
  let slept: number;
  let t: number;
  let cfg: config.Cluster;
  let done: () => void;

  beforeEach(() => {
    let d: string;
    [d, done] = tempDir();
    cfg = resolve(d);
    views = [];
    errors = {};
    runs = {};
    refs = {};
    gone = new Set();
    have = new Set(['agentlab/agent:latest', 'x']);
    pullable = true;
    pulled = [];
    quiet();
    slept = 0;
    t = 0;
  });
  afterEach(() => {
    done();
  });

  async function settle(
    kind: StackKind = 'agent',
    timeoutS = 60,
    onStuck?: (names: string[]) => Promise<void>,
  ): Promise<void> {
    let last: Row[] = [];
    let at = 0;
    spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd[1] === 'ps') {
        last = views[at++] ?? last;
        return [0, last.map((r) => r.join('\t')).join('\n')];
      }
      const name = cmd.at(-1) ?? '';
      if (cmd[1] === 'inspect' && cmd[3]?.includes('.Config.Image')) {
        return [0, `${refs[name] ?? 'img:latest'}\t${runs[name] ?? 'new'}`];
      }
      if (cmd[1] === 'inspect') return [0, errors[name] ?? ''];
      if (cmd[1] === 'image' && cmd[3] === '-f') return gone.has(name) ? [1, 'No such image'] : [0, 'new'];
      if (cmd[1] === 'image') return have.has(name) ? [0, '[]'] : [1, 'No such image'];
      if (cmd[1] === 'pull') {
        pulled.push(name);
        return pullable ? [0, ''] : [1, `Error response from daemon: manifest for ${name} not found`];
      }
      return [0, ''];
    });
    await deploy.settle(cfg, 'agentlab-agent-sara', kind, AGENT_TEXT, {
      timeoutS,
      sleep: (s) => {
        slept++;
        t += s;
        return Promise.resolve();
      },
      now: () => t,
      ...(onStuck ? { onStuck } : {}),
    });
  }

  test('a container Docker could not start fails at once with its error', async () => {
    views = [
      [
        ['agent-x', 'created', 'Created', 'agent', 'abc123'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    errors = { 'agent-x': 'Bind for 0.0.0.0:80 failed: port is already allocated' };
    const message = await failureOf(() => settle());
    expect(slept).toBe(0);
    expect(message).toContain('failed to start');
    expect(message).toContain('port is already allocated');
  });

  test('waits until every service runs', async () => {
    const created: Row[] = [
      ['agent-x', 'created', 'Created', 'agent', 'abc123'],
      ['files-x', 'created', 'Created', 'files', 'abc123'],
    ];
    const running: Row[] = [
      ['agent-x', 'running', 'Up 2 seconds', 'agent', 'abc123'],
      ['files-x', 'running', 'Up', 'files', 'abc123'],
    ];
    views = [created, created, running];
    await settle();
    expect(slept).toBe(2);
  });

  test('created but never running fails with the states', async () => {
    views = [
      [
        ['agent-x', 'created', 'Created', 'agent', 'abc123'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    const message = await failureOf(() => settle());
    expect(message).toContain('did not come up');
    expect(message).toContain('agent-x created');
  });

  test('old containers and leftovers do not count', async () => {
    views = [
      [
        ['agent-x', 'running', 'Up 3 days', 'agent', 'old999'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
      [
        ['f7f906c03f57_agent-x', 'running', 'Up', 'agent', 'abc123'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    await failureOf(() => settle('agent', 20));
  });

  test('an old container that still stands gets one replacement', async () => {
    const stuck: Row[] = [
      ['agent-x', 'running', 'Up 3 days (unhealthy)', 'agent', 'old999'],
      ['files-x', 'running', 'Up', 'files', 'abc123'],
    ];
    const fresh: Row[] = [
      ['agent-x', 'running', 'Up 1 second', 'agent', 'abc123'],
      ['files-x', 'running', 'Up', 'files', 'abc123'],
    ];
    views = [...Array.from({ length: 40 }, () => stuck), fresh];
    const replaced: string[][] = [];
    quiet();
    await settle('agent', 20 * 60, (names) => {
      replaced.push(names);
      return Promise.resolve();
    });
    expect(replaced).toEqual([['agent-x']]);
    expect(t).toBeGreaterThanOrEqual(deploy.STUCK_S);
  });

  test('a container of this render on an older image does not count, and gets one replacement', async () => {
    const running: Row[] = [
      ['agent-x', 'running', 'Up 3 days', 'agent', 'abc123'],
      ['files-x', 'running', 'Up', 'files', 'abc123'],
    ];
    views = [running];
    runs = { 'agent-x': 'old' };
    const replaced: string[][] = [];
    quiet();
    const message = await failureOf(() =>
      settle('agent', 20 * 60, (names) => {
        replaced.push(names);
        return Promise.resolve();
      }),
    );
    expect(replaced).toEqual([['agent-x']]);
    expect(message).toContain('did not come up');
    expect(message).toContain('agent-x running (runs an older img:latest)');
  });

  test('a rebuilt image is newer by id, even when the cached build kept its old creation time', () => {
    spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd[1] === 'ps') return [0, 'c1\nc2'];
      if (cmd[1] === 'inspect') return [0, cmd.at(-1) === 'c1' ? 'img:latest\tsha256:old' : 'other:1\tsha256:o'];
      if (cmd[1] === 'image') return [0, cmd.at(-1) === 'img:latest' ? 'sha256:new' : 'sha256:o'];
      return [0, ''];
    });
    expect(deploy.staleImages(cfg, 'agentlab-agent-sara')).toEqual(['img:latest']);
  });

  test('a container whose image is gone fails at once when the image its service wants is gone too', async () => {
    views = [
      [
        ['agent-x', 'running', 'Up 3 days', 'agent', 'abc123'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    gone = new Set(['img:latest']);
    have = new Set(['x']);
    const message = await failureOf(() => settle());
    expect(slept).toBe(0);
    expect(pulled).toEqual([]); // agentlab's own images are built, never pulled
    expect(message).toContain('failed to start');
    expect(message).toContain(
      'agent-x running (its image img:latest is no longer on this host; agentlab/agent:latest is not on this host, ' +
        'and only a build makes it',
    );
  });

  // an upgrade (x:old -> x) whose old tag was removed while the old container still runs on it
  const upgrading: Row[] = [
    ['agent-x', 'running', 'Up', 'agent', 'abc123'],
    ['files-x', 'running', 'Up 3 days', 'files', 'old999'],
  ];
  const upgraded: Row[] = [
    ['agent-x', 'running', 'Up', 'agent', 'abc123'],
    ['files-y', 'running', 'Up 1 second', 'files', 'abc123'],
  ];

  test('an old container on an image no longer on the host waits for the deploy to replace it', async () => {
    views = [upgrading, upgrading, upgrading, upgraded];
    refs = { 'files-x': 'x:old' };
    gone = new Set(['x:old']);
    await settle();
    expect(slept).toBe(3);
    expect(pulled).toEqual([]);
  });

  test('the image a service wants, missing from the host, is pulled once while its old container waits', async () => {
    views = [upgrading, upgrading, upgrading, upgraded];
    refs = { 'files-x': 'x:old' };
    gone = new Set(['x:old']);
    have = new Set(['agentlab/agent:latest']);
    await settle();
    expect(pulled).toEqual(['x']);
    expect(slept).toBe(3);
  });

  test('an old container on a gone image still gets one replacement when the deploy never replaces it', async () => {
    views = [upgrading];
    refs = { 'files-x': 'x:old' };
    gone = new Set(['x:old']);
    const replaced: string[][] = [];
    await failureOf(() =>
      settle('agent', 20 * 60, (names) => {
        replaced.push(names);
        return Promise.resolve();
      }),
    );
    expect(replaced).toEqual([['files-x']]);
  });

  test('an old container on a gone image fails at once when the image its service wants cannot be pulled', async () => {
    views = [upgrading];
    refs = { 'files-x': 'x:old' };
    gone = new Set(['x:old']);
    have = new Set(['agentlab/agent:latest']);
    pullable = false;
    const message = await failureOf(() => settle());
    expect(slept).toBe(0);
    expect(message).toContain(
      'files-x running (its image x:old is no longer on this host; x is not on this host and cannot be pulled: ' +
        'Error response from daemon: manifest for x not found)',
    );
  });

  test('the deploy log says each change of the containers, once', async () => {
    views = [upgrading, upgrading, upgraded];
    await settle();
    const progress = OUT.messages.filter((m) => m.startsWith('agentlab-agent-sara +'));
    expect(progress).toEqual([
      'agentlab-agent-sara +0s: agent-x running, files-x running; Coolify: -',
      'agentlab-agent-sara +3s: agent-x running, files-y running; Coolify: -', // polled after 1 s, then 2 s
    ]);
  });

  test('the services and images are read from the rendered file', () => {
    expect(deploy.composeImages(AGENT_TEXT)).toEqual(
      new Map([
        ['agent', 'agentlab/agent:latest'],
        ['files', 'x'],
      ]),
    );
    expect(deploy.composeImages('# a.\nservices:\n  a:\n    image: "gtstef/filebrowser:2.1.0-stable"\n')).toEqual(
      new Map([['a', 'gtstef/filebrowser:2.1.0-stable']]),
    );
  });

  test('force remove kills the shim of a container that never exits', () => {
    const cid = 'a'.repeat(64);
    const calls: string[][] = [];
    quiet();
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd);
      if (cmd[0] === 'docker' && cmd[1] === 'rm') {
        const tries = calls.filter((c) => c[0] === 'docker' && c[1] === 'rm').length;
        return tries > 1 ? [0, ''] : [1, 'did not receive an exit event'];
      }
      if (cmd[0] === 'docker' && cmd[1] === 'inspect') return [0, cid];
      if (cmd[0] === 'pgrep') return [0, '4242'];
      return [0, ''];
    });
    deploy.forceRemove('agent-x');
    expect(calls).toContainEqual(['kill', '-9', '4242']);
    expect(calls.find((c) => c[0] === 'pgrep')?.join(' ')).toContain(`-id ${cid}`);
    expect(OUT.warnings.at(-1)).toContain('reboot');
  });

  test('leftovers are reported once the stack is up', async () => {
    views = [
      [
        ['f7f906c03f57_agent-x', 'exited', 'Exited (0)', 'agent', 'abc123'],
        ['agent-x', 'running', 'Up', 'agent', 'abc123'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    quiet();
    await settle();
    expect(OUT.warnings.at(-1)).toContain('f7f906c03f57_agent-x');
  });

  test('an unconfigured companion counts as up', async () => {
    views = [
      [
        ['c-x', 'exited', 'Exited (0) 5 seconds ago', 'agent', 'abc123'],
        ['f', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    await settle('companion');
  });

  test('services are read from the rendered file', () => {
    expect(deploy.composeServices(AGENT_TEXT)).toEqual(new Set(['agent', 'files']));
    expect(render.renderedDigest(AGENT_TEXT)).toBe('abc123');
  });

  test('every rendered service is stamped with its render', () => {
    const text = render.allFiles(cfg).get('compose/agentlab-agent-sara/docker-compose.yml') ?? '';
    const digest = render.renderedDigest(text);
    expect(digest).toMatch(/^[0-9a-f]{16}$/);
    const stamps = [...text.matchAll(/agentlab\.rendered: "?(\w+)/g)].map((m) => m[1]);
    expect(stamps).toEqual(Array.from({ length: deploy.composeServices(text).size }, () => digest));
  });
});

describe('CoolifyWait', () => {
  // an Api whose calls answer `answers` in turn; the calls it got
  function api(...answers: unknown[]): [coolify.Api, string[]] {
    const calls: string[] = [];
    const a = new coolify.Api(resolve());
    spyOn(a, 'call').mockImplementation((method, path) => {
      calls.push(`${method} ${path}`);
      return Promise.resolve(answers.shift());
    });
    return [a, calls];
  }

  test('waits for the queued deployment', async () => {
    const [a] = api({ status: 'queued' }, { status: 'in_progress' }, { status: 'finished' });
    const slept: number[] = [];
    await coolify.wait(
      a,
      'agentlab-core',
      'd1',
      600,
      (s) => {
        slept.push(s);
        return Promise.resolve();
      },
      () => 0,
    );
    expect(slept).toHaveLength(2);
  });

  test("a failed deployment surfaces Coolify's log", async () => {
    const logs =
      '[{"output": "Pulling"}, {"output": "Error response from daemon: Conflict. The container name is in use"}]';
    const [a] = api({ status: 'failed', logs });
    const message = await failureOf(() =>
      coolify.wait(
        a,
        'agentlab-agent-sara',
        'd1',
        600,
        () => Promise.resolve(),
        () => 0,
      ),
    );
    expect(message).toContain('Conflict');
  });

  test('deploy waits only when Coolify gives a deployment id', async () => {
    const [d, done] = tempDir();
    try {
      writeFileSync(coolify.uuidFile(d), 'svc1');
      const cfg = resolve();
      const [waits, calls] = api({}, { deployments: [{ deployment_uuid: 'd1' }] }, { status: 'finished' });
      await coolify.deploy(waits, cfg, 'agentlab-core', 'core', null, d, 'services: {}\n');
      expect(calls.at(-1)).toBe('GET /deployments/d1');
      const [started, calls2] = api({}, { message: 'Service deployment started.' });
      await coolify.deploy(started, cfg, 'agentlab-core', 'core', null, d, 'services: {}\n');
      expect(calls2.some((c) => c.startsWith('GET /deployments/'))).toBe(false);
    } finally {
      done();
    }
  });
});

describe('Record', () => {
  test('the last run is kept for status and doctor', () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(d);
      update.record(cfg, { scheduled: true, result: 'deferred', agents_deferred: ['omar'] });
      const last = update.last(cfg);
      expect([last.result, last.agents_deferred]).toEqual(['deferred', ['omar']]);
      const raw = readFileSync(update.statePath(cfg), 'utf8');
      expect(raw).toBe(JSON.stringify(JSON.parse(raw), null, 2));
      expect(last.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    } finally {
      done();
    }
  });
});

describe('HostServices', () => {
  async function restarts(changed: number): Promise<string[]> {
    const started: Record<string, string> = { 'agentlab-watch.service': '@1000', 'agentlab-throttle.service': '@3000' };
    const calls: string[][] = [];
    const run = spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd);
      return [0, cmd[1] === 'show' ? (started[cmd.at(-1) ?? ''] ?? '') : ''];
    });
    try {
      await apply.hostServices(new Plan(false), changed);
    } finally {
      run.mockRestore();
    }
    return calls.filter((c) => c[1] === 'restart').map((c) => c.at(-1) ?? '');
  }

  test('only services older than their code restart', async () => {
    expect(await restarts(2000)).toEqual(['agentlab-watch.service']);
    expect(await restarts(500)).toEqual([]);
  });

  test('the code time is the newest source file, tests and dependencies left out', () => {
    const [d, done] = tempDir();
    try {
      mkdirSync(`${d}/watch/node_modules`, { recursive: true });
      mkdirSync(`${d}/watch/test`, { recursive: true });
      const files: [string, number][] = [
        ['cluster.ts', 100],
        ['watch/store.ts', 200],
        ['watch/store.test.ts', 700],
        ['watch/test/fake.ts', 800],
        ['watch/node_modules/x.ts', 900],
      ];
      for (const [name, t] of files) {
        writeFileSync(`${d}/${name}`, '');
        utimesSync(`${d}/${name}`, t, t);
      }
      expect(apply.codeChangedAt([d])).toBe(200);
    } finally {
      done();
    }
  });

  test('in a release, the switch to it is the code change: git archive gives every file the commit time', () => {
    const [d, done] = tempDir();
    try {
      mkdirSync(`${d}/rel/abc-none`, { recursive: true });
      symlinkSync('abc-none', `${d}/rel/current`);
      const switched = lstatSync(`${d}/rel/current`).mtimeMs / 1000;
      expect(apply.releaseSwitchedAt(`${d}/rel/current`, `${d}/rel/abc-none`)).toBe(switched);
      expect(apply.releaseSwitchedAt(`${d}/rel/current`, d)).toBeNull(); // a development checkout
      expect(apply.releaseSwitchedAt(`${d}/nowhere`, d)).toBeNull();
    } finally {
      done();
    }
  });

  // A dry apply with the host units running since long before the code: what the file times would restart.
  async function dryApply(inPlace: boolean, only: string[] | null, released: boolean): Promise<string[]> {
    const [d, done] = tempDir();
    try {
      quiet();
      const path = `${d}/cluster.toml`;
      writeFileSync(path, BASE.replace('{data}', d));
      spyOn(reload, 'currentRelease').mockReturnValue(released ? { dir: d, name: 'abc-none' } : null);
      spyOn(reload, 'reload').mockResolvedValue({ host: [], restarted: [], recorded: [], containers: [] });
      const run = spyOn(util, 'run').mockImplementation((cmd) => {
        if (cmd[0] !== 'systemctl') return [1, ''];
        return [0, cmd[1] === 'show' ? '@1' : ''];
      });
      spyOn(images, 'absent').mockReturnValue([]);
      spyOn(storagegc.host, 'df').mockReturnValue(null);
      try {
        await apply.apply(config.load(path), path, true, null, false, only && new Set(only), false, inPlace);
      } finally {
        run.mockRestore();
      }
      return OUT.changes.map((c) => c.change).filter((c) => c.startsWith('restart agentlab-'));
    } finally {
      done();
    }
  }

  const BOTH = [
    'restart agentlab-watch.service onto its new code',
    'restart agentlab-throttle.service onto its new code',
  ];

  test('a standalone apply with `only` restarts the host units by file times: it has no reload', async () => {
    expect(await dryApply(true, ['sara'], true)).toEqual(BOTH);
  });

  test('a standalone apply with no release restarts the host units by file times: it has no reload', async () => {
    expect(await dryApply(true, null, false)).toEqual(BOTH);
  });

  test('a full standalone apply leaves the host units to its own reload, which restarts them by their code key', async () => {
    expect(await dryApply(true, null, true)).toEqual([]);
  });

  test("an update's apply leaves the host units to the reload the update runs, whatever it has", async () => {
    expect(await dryApply(false, null, false)).toEqual([]);
  });

  test('an update runs its apply without the in-place reload, then reloads itself', async () => {
    const applies: boolean[] = [];
    let reloads = 0;
    spyOn(apply, 'apply').mockImplementation((_cfg, _path, _dry, _stack, _build, _only, _force, inPlace) => {
      applies.push(inPlace ?? true);
      return Promise.resolve({ changed_files: [], companion_templates: {}, conversions: [] });
    });
    spyOn(reload, 'reload').mockImplementation(() => {
      reloads += 1;
      throw new Failed('stop after reload'); // it restarts the host units by their code key, once
    });
    spyOn(util, 'needRoot').mockImplementation(() => undefined);
    spyOn(update, 'head').mockReturnValue('abc'); // a release has no git checkout to ask
    spyOn(update, 'applyKey').mockReturnValue('k');
    spyOn(update, 'unchanged').mockResolvedValue(false);
    spyOn(images, 'local').mockReturnValue(false);
    spyOn(images, 'needed').mockReturnValue([]);
    spyOn(images, 'pull').mockResolvedValue(undefined);
    spyOn(install, 'basePackages').mockResolvedValue(undefined);
    spyOn(storagegc, 'guard').mockResolvedValue(undefined);
    spyOn(safe, 'rollbackTarget').mockReturnValue(null);
    const [d, done] = tempDir();
    try {
      await update.runUpdate(resolve(d), '/dev/null', { pulled: true }).catch(() => undefined);
    } finally {
      done();
    }
    expect(applies).toEqual([false]);
    expect(reloads).toBe(1);
  });
});
