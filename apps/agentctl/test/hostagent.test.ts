// Ported from cli/tests/test_hostagent.py: the host agent's config, rendering, apply and status.
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { chmodSync, chownSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as config from '../src/config.ts';
import { Checks } from '../src/health.ts';
import * as hostagent from '../src/hostagent.ts';
import * as render from '../src/render.ts';
import * as util from '../src/util.ts';
import { OUT, Plan, REPO, writeIfChanged } from '../src/util.ts';
import { BASE, ONE, problems, quiet, resolve, type Sections, tempDir } from './helpers.ts';

afterEach(() => {
  mock.restore();
  hostagent.host.unitPath = hostagent.UNIT_PATH;
  quiet();
});

function on(sections: Sections = {}): config.Cluster {
  return resolve(ONE, { host_agent__enabled: true, host_agent__port: 7181, ...sections });
}

describe('Config', () => {
  test('off by default and never in cluster.json', () => {
    const cfg = resolve(ONE);
    expect(cfg.host_agent.enabled).toBe(false);
    expect(JSON.parse(config.toJson(cfg))).not.toHaveProperty('host_agent');
  });

  test("on, it lives in its own folder and is the first admin's in the hub", () => {
    const cfg = on({ cluster__publish_address: '100.64.0.5' });
    const ha = cfg.host_agent;
    expect([ha.home, ha.workspace]).toEqual(['/srv/agentlab/hostagent/home', '/srv/agentlab/hostagent/workspace']);
    expect(ha.address).toBe('100.64.0.5'); // the published ports' address unless it has its own
    expect((JSON.parse(config.toJson(cfg)) as Record<string, unknown>)['host_agent']).toEqual({
      id: 'host',
      owner: 'boss@example.com',
      upstream: 'http://10.207.0.1',
      publish: { t3: 7181 },
      host: true,
    });
    expect(config.HOST_AGENT_ADDRESS).toBe(config.gateway(render.EDGE_SUBNET));
  });

  test('problems', () => {
    const port = { host_agent__enabled: true, host_agent__port: 7181 };
    expect(problems(BASE, port)).toContain('needs auth.mode "tailscale" or "none"');
    expect(problems(ONE, { host_agent__enabled: true })).toContain('[host_agent] port');
    expect(problems(`${ONE}\n[hub]\npublish = 7181\n`, port)).toContain('already a published port');
    expect(problems(ONE, { ...port, host_agent__address: 'pc' })).toContain('must be an IP address');
    expect(problems(ONE, { host_agent__enabled: 'yes' })).toContain('enabled must be true or false');
    expect(problems(ONE.replace('id = "omar"', 'id = "host"'), port)).toContain("named 'host'");
    expect(problems(ONE, { host_agent__pool: 'sara' })).toContain("unknown key 'pool'");
  });

  test('T3 defaults to auto mode in the project folder, with no projects or context of its own', () => {
    const ha = on().host_agent;
    expect([ha.model, ha.runtime_mode, ha.thread_mode, ha.projects, ha.context]).toEqual(['', 'auto', 'local', [], '']);
    expect(hostagent.t3Defaults(on())).toEqual({ defaultRuntimeMode: 'auto', defaultThreadEnvMode: 'local' });
    const set = on({ host_agent__model: 'claude-opus-5-5', host_agent__thread_mode: 'worktree' });
    expect(hostagent.t3Defaults(set)).toEqual({
      defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
      defaultRuntimeMode: 'auto',
      defaultThreadEnvMode: 'worktree',
    });
    expect(hostagent.instanceOf('gpt-5.5')).toBe('codex');
    const listed = on({
      host_agent__projects: [{ name: 'Lab', path: '/srv/lab/' }],
      host_agent__context: '/etc/ctx.md',
    });
    expect(listed.host_agent.projects).toEqual([{ name: 'Lab', path: '/srv/lab' }]);
    expect(listed.host_agent.context).toBe('/etc/ctx.md');
  });

  test('never full access, and projects and context are absolute paths', () => {
    const port = { host_agent__enabled: true, host_agent__port: 7181 };
    expect(problems(ONE, { ...port, host_agent__runtime_mode: 'full-access' })).toContain('never bypass');
    expect(problems(ONE, { ...port, host_agent__runtime_mode: 'yolo' })).toContain('runtime_mode must be one of');
    expect(problems(ONE, { ...port, host_agent__thread_mode: 'cloud' })).toContain('thread_mode must be');
    expect(problems(ONE, { ...port, host_agent__model: 'two words' })).toContain('model must be a model id');
    expect(problems(ONE, { ...port, host_agent__context: 'ctx.md' })).toContain('context must be an absolute path');
    expect(problems(ONE, { ...port, host_agent__projects: 'lab' })).toContain('projects must be a list');
    const one = { name: 'Lab', path: '/srv/lab' };
    expect(problems(ONE, { ...port, host_agent__projects: [one, { ...one, name: 'Again' }] })).toContain(
      'listed twice',
    );
    expect(problems(ONE, { ...port, host_agent__projects: [{ name: 'Lab', path: 'lab' }] })).toContain(
      'path must be an absolute path',
    );
    expect(problems(ONE, { ...port, host_agent__projects: [{ path: '/srv/lab' }] })).toContain('needs a name');
    expect(problems(ONE, { ...port, host_agent__projects: [{ ...one, mode: 'x' }] })).toContain("unknown key 'mode'");
  });
});

describe("T3's defaults", () => {
  const want = { defaultRuntimeMode: 'auto', defaultThreadEnvMode: 'local' };

  test('fill in what is missing and leave the rest of T3 alone', () => {
    const got = hostagent.mergeT3({ theme: 'dark' }, want, {});
    expect(got).toEqual({ settings: { theme: 'dark', ...want }, set: Object.keys(want), kept: [] });
  });

  test("a value the person chose in T3 stays; one agentctl set follows the config's change", () => {
    const chosen = hostagent.mergeT3({ defaultThreadEnvMode: 'worktree' }, want, { defaultThreadEnvMode: 'local' });
    expect(chosen.kept).toEqual(['defaultThreadEnvMode']);
    expect(chosen.settings['defaultThreadEnvMode']).toBe('worktree');
    const changed = hostagent.mergeT3(
      { defaultThreadEnvMode: 'local' },
      { defaultThreadEnvMode: 'worktree' },
      { defaultThreadEnvMode: 'local' },
    );
    expect(changed.set).toEqual(['defaultThreadEnvMode']);
    expect(changed.settings['defaultThreadEnvMode']).toBe('worktree');
    expect(hostagent.mergeT3(want, want, {}).set).toEqual([]);
  });

  test('full access is never kept, even when the person chose it', () => {
    const got = hostagent.mergeT3({ defaultRuntimeMode: 'full-access' }, want, { defaultRuntimeMode: 'auto' });
    expect(got.settings['defaultRuntimeMode']).toBe('auto');
    expect(got.kept).toEqual([]);
  });
});

describe('The context file', () => {
  test("Claude Code imports it, Codex's AGENTS.md names it, each once and keeping what is there", () => {
    expect(hostagent.claudeMd(undefined, '/ctx.md')).toBe('@/ctx.md\n');
    expect(hostagent.claudeMd('Be brief.\n', '/ctx.md')).toBe('@/ctx.md\n\nBe brief.\n');
    expect(hostagent.claudeMd('\n@/ctx.md\n\nBe brief.\n', '/ctx.md')).toBe('\n@/ctx.md\n\nBe brief.\n');
    expect(hostagent.agentsMd(undefined, '/ctx.md')).toBe(
      '# Host agent\n\nAt the start of every session read /ctx.md.\n',
    );
    expect(hostagent.agentsMd('# Mine', '/ctx.md')).toBe('# Mine\n\nAt the start of every session read /ctx.md.\n');
    expect(hostagent.agentsMd('Read /ctx.md first.\n', '/ctx.md')).toBe('Read /ctx.md first.\n');
  });
});

describe('The trust rule', () => {
  test("every folder a rendered container writes counts, read-only mounts don't", () => {
    const writable = render.writableMounts(on());
    expect(writable).toContain('/srv/agentlab/agents');
    expect(writable).toContain('/srv/agentlab/secrets');
    expect(writable).not.toContain('/srv/agentlab/rendered');
  });

  test('a project or context inside one is left out; a folder that only holds one is fine', () => {
    const cfg = on({
      host_agent__projects: [
        { name: 'Pool', path: '/srv/agentlab/agents/sara/workspace' },
        { name: 'All', path: '/srv/agentlab' },
      ],
      host_agent__context: '/srv/agentlab/companions/ctx.md',
    });
    const writable = [...render.writableMounts(cfg), '/data/coolify'];
    expect(hostagent.unsafePaths(cfg, writable)).toEqual([
      ['/srv/agentlab/agents/sara/workspace', '/srv/agentlab/agents'],
      ['/srv/agentlab/companions/ctx.md', '/srv/agentlab/companions'],
    ]);
    expect(hostagent.insideWritable('/data/coolify-old', ['/data/coolify'])).toBe('');
  });
});

describe('Setup', () => {
  // A host agent under `d` with its tools in place (empty files), set up for real but with systemd untouched.
  function fresh(d: string, sections: Sections = {}): config.Cluster {
    const cfg = on({ cluster__data: d, host_agent__model: 'claude-opus-5-5', ...sections });
    for (const rel of Object.values(hostagent.TOOLS)) {
      mkdirSync(dirname(`${cfg.host_agent.home}/${rel}`), { recursive: true });
      writeFileSync(`${cfg.host_agent.home}/${rel}`, '');
    }
    return cfg;
  }

  function mocks(projects: hostagent.LiveProject[] = []): { added: string[] } {
    quiet();
    const added: string[] = [];
    spyOn(hostagent.host, 'active').mockReturnValue(false);
    spyOn(hostagent.host, 'insideUnit').mockReturnValue(false);
    spyOn(hostagent.host, 'dockerMounts').mockReturnValue([]);
    spyOn(hostagent.host, 'projects').mockImplementation(() => [
      ...projects,
      ...added.map((path) => ({ path, deleted: false })),
    ]);
    spyOn(hostagent.host, 'addProject').mockImplementation((_cfg, p) => {
      added.push(p.path);
    });
    return { added };
  }

  test('--root writes a whole setup under a throwaway folder, root-only, and touches no systemd', async () => {
    const [d, done] = tempDir();
    try {
      const project = `${d}/repo`;
      mkdirSync(`${project}/.git`, { recursive: true });
      if (util.isRoot()) chownSync(project, 65534, 65534); // a repository root doesn't own
      writeFileSync(`${d}/ctx.md`, 'who you work for\n');
      const cfg = on({
        cluster__data: '/srv/agentlab',
        host_agent__model: 'claude-opus-5-5',
        host_agent__projects: [{ name: 'Repo', path: project }],
        host_agent__context: `${d}/ctx.md`,
      });
      const root = `${d}/throwaway`;
      const { added } = mocks();
      const runs = spyOn(util, 'run');
      const ha = cfg.host_agent;
      for (const rel of Object.values(hostagent.TOOLS)) {
        // its tools in place where --root puts its home, so no installer runs
        mkdirSync(dirname(`${root}${ha.home}/${rel}`), { recursive: true });
        writeFileSync(`${root}${ha.home}/${rel}`, '');
      }
      const got = await hostagent.setup(cfg, { dry: false, root });
      expect(got.changes).toBeGreaterThan(0);
      expect(added).toEqual([project]);
      expect(runs.mock.calls.some(([cmd]) => cmd[0] === 'systemctl' || cmd[0] === 'systemd-run')).toBe(false);
      const home = `${root}${ha.home}`;
      const folder = dirname(home);
      expect(readFileSync(`${root}${hostagent.UNIT_PATH}`, 'utf8')).toBe(
        hostagent.unit({ ...cfg, host_agent: { ...ha, home, workspace: `${root}${ha.workspace}` } }),
      );
      expect(JSON.parse(readFileSync(`${home}/${hostagent.T3_SETTINGS}`, 'utf8'))).toEqual({
        defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
        defaultRuntimeMode: 'auto',
        defaultThreadEnvMode: 'local',
      });
      expect(readFileSync(`${home}/${hostagent.CLAUDE_MD}`, 'utf8')).toBe(`@${d}/ctx.md\n`);
      expect(readFileSync(`${home}/${hostagent.AGENTS_MD}`, 'utf8')).toContain(`${d}/ctx.md`);
      const [, safe] = util.run(['git', 'config', '--file', `${home}/.gitconfig`, '--get-all', 'safe.directory']);
      expect(safe).toBe(project);
      const mode = (p: string): number => statSync(p).mode & 0o777;
      for (const f of [home, `${folder}/run`, `${folder}/bin`, `${folder}/queue`, `${root}${ha.workspace}`]) {
        expect(mode(f)).toBe(0o700);
      }
      for (const f of [
        `${folder}/supervisord.conf`,
        `${folder}/applied.json`,
        `${home}/.gitconfig`,
        `${home}/.claude/settings.json`,
        `${home}/${hostagent.T3_SETTINGS}`,
      ]) {
        expect(mode(f)).toBe(0o600);
      }
      expect(hostagent.host.unitPath).toBe(hostagent.UNIT_PATH); // put back
      quiet();
      expect((await hostagent.setup(cfg, { dry: false, root })).changes).toBe(0); // idempotent
    } finally {
      done();
    }
  });

  test('a dry run shows each file as a diff and writes nothing', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = fresh(d);
      mocks();
      hostagent.host.unitPath = `${d}/unit`;
      await hostagent.ensure(cfg, new Plan(true));
      const said = OUT.messages.join('\n');
      expect(said).toContain(`would set the host agent's T3 defaultModelSelection`);
      expect(said).toContain('+  "defaultRuntimeMode": "auto",');
      expect(said).toContain(`+++ ${d}/unit (after)`);
      expect(util.exists(`${d}/unit`)).toBe(false);
      expect(util.exists(`${cfg.host_agent.home}/${hostagent.T3_SETTINGS}`)).toBe(false);
    } finally {
      done();
    }
  });

  test("the person's changes in T3 stay: a key they set, a project they removed", async () => {
    const [d, done] = tempDir();
    try {
      mkdirSync(`${d}/lab`);
      const cfg = fresh(d, { host_agent__projects: [{ name: 'Lab', path: `${d}/lab` }] });
      hostagent.host.unitPath = `${d}/unit`;
      mocks();
      await hostagent.ensure(cfg, new Plan(false), false);
      const settings = `${cfg.host_agent.home}/${hostagent.T3_SETTINGS}`;
      writeFileSync(settings, JSON.stringify({ defaultThreadEnvMode: 'worktree', defaultRuntimeMode: 'full-access' }));
      mock.restore();
      mocks([{ path: `${d}/lab`, deleted: true }]);
      await hostagent.ensure(cfg, new Plan(false), false);
      const after = JSON.parse(readFileSync(settings, 'utf8')) as Record<string, unknown>;
      expect(after['defaultThreadEnvMode']).toBe('worktree');
      expect(after['defaultRuntimeMode']).toBe('auto');
      expect(OUT.messages).toContain("the host agent's T3 keeps its own defaultThreadEnvMode (changed in T3)");
      expect(OUT.messages).toContain(`the host agent's T3 keeps Lab removed (${d}/lab was removed in T3)`);
      expect(OUT.changes.some((c) => c.change.startsWith('add the project'))).toBe(false);
    } finally {
      done();
    }
  });

  test('a project or context a container can write is left out with a warning', async () => {
    const [d, done] = tempDir();
    try {
      mkdirSync(`${d}/agents/sara`, { recursive: true });
      const cfg = fresh(d, {
        host_agent__projects: [{ name: 'Sara', path: `${d}/agents/sara` }],
        host_agent__context: `${d}/companions/ctx.md`,
      });
      hostagent.host.unitPath = `${d}/unit`;
      const { added } = mocks();
      await hostagent.ensure(cfg, new Plan(false), false);
      expect(added).toEqual([]);
      expect(util.exists(`${cfg.host_agent.home}/${hostagent.CLAUDE_MD}`)).toBe(false);
      expect(OUT.warnings.filter((w) => w.includes('a container can write it'))).toHaveLength(2);
    } finally {
      done();
    }
  });

  test('setup needs the host agent on', async () => {
    let error: unknown;
    try {
      await hostagent.setup(resolve(ONE), { dry: true, root: '' });
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toContain('the host agent is off');
  });
});

describe('Rendering', () => {
  test('the firewall keeps containers off its ports', () => {
    expect(render.firewall(resolve(ONE))).not.toContain('host agent');
    const rules = render.firewall(on());
    expect(rules).toContain('ip daddr 10.207.0.1 tcp dport 8790 iifname != "al-edge" counter drop');
    for (const bridges of ['docker0', 'br-*', 'al-*']) {
      expect(rules).toContain(`iifname "${bridges}" tcp dport 7181 counter drop`);
    }
    // routed out and back in
    expect(render.firewall(on({ cluster__publish_address: '0.0.0.0' }))).toContain(
      'fib daddr type local tcp dport 7181 counter drop',
    );
    expect(render.firewall(on({ cluster__publish_address: '100.64.0.5' }))).toContain(
      'ip daddr 100.64.0.5 tcp dport 7181',
    );
  });

  test("it runs the image's processes from its own folders only", () => {
    const cfg = on({ cluster__publish_address: '100.64.0.5' });
    const conf = hostagent.supervisord(cfg);
    expect(conf).toContain('command=/srv/agentlab/hostagent/home/.local/bin/t3 serve --host 100.64.0.5 --port 7181');
    expect(conf).toContain('/apps/accounts/src/main.ts');
    expect(conf).toContain('command=/srv/agentlab/hostagent/bin/agent-teamclaude server --headless');
    expect(conf).toContain('ACCOUNTS_BIND="10.207.0.1"');
    expect(conf).toContain('AGENT_WORKSPACE="/srv/agentlab/hostagent/workspace"');
    expect(conf).toContain('AGENTLAB_PUBLISHED="t3=7181"');
    // nothing from a path a container can write: agents' folders are under <data>/agents
    for (const text of [conf, hostagent.unit(cfg), hostagent.path(cfg)]) {
      expect(text).not.toContain('/srv/agentlab/agents');
    }
    expect(hostagent.unit(cfg)).toContain(
      'ExecStart=/usr/bin/supervisord -n -c /srv/agentlab/hostagent/supervisord.conf',
    );
  });
});

describe('Apply', () => {
  async function plan(cfg: config.Cluster, unitPath: string, active = false, inside = false): Promise<string[]> {
    quiet();
    hostagent.host.unitPath = unitPath;
    spyOn(hostagent.host, 'active').mockReturnValue(active);
    spyOn(hostagent.host, 'insideUnit').mockReturnValue(inside);
    spyOn(hostagent.host, 'dockerMounts').mockReturnValue([]);
    await hostagent.ensure(cfg, new Plan(true));
    return OUT.changes.map((c) => c.change);
  }

  test("run from the host agent's own terminal, it restarts the host agent only after agentctl exits", async () => {
    const [d, done] = tempDir();
    try {
      const changes = await plan(on({ cluster__data: d }), `${d}/unit`, true, true);
      expect(changes.at(-1)).toEndWith('once this agentctl exits');
      expect(OUT.changes.at(-1)?.command).toEqual(hostagent.restartAfterExit(process.pid));
      expect(hostagent.restartAfterExit(42).at(-1)).toBe(
        `while kill -0 42 2>/dev/null; do sleep 1; done; exec systemctl restart ${hostagent.UNIT}`,
      );
    } finally {
      done();
    }
  });

  test('on, it installs, writes and starts', async () => {
    const [d, done] = tempDir();
    try {
      const changes = await plan(on({ cluster__data: d }), `${d}/unit`);
      expect(changes).toContain(`create ${d}/hostagent/home`);
      expect(changes.some((c) => c.startsWith("install the host agent's claude"))).toBe(true);
      expect(changes).toContain("set the host agent's Claude Code to auto mode");
      expect(changes).toContain(`write ${d}/unit`);
      expect(changes.at(-1)).toStartWith('start the host agent');
    } finally {
      done();
    }
  });

  test('settled does nothing, and off removes only the unit', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = on({ cluster__data: d });
      const ha = cfg.host_agent;
      for (const rel of [...Object.values(hostagent.TOOLS), '.claude/settings.json']) {
        mkdirSync(dirname(`${ha.home}/${rel}`), { recursive: true });
        writeFileSync(`${ha.home}/${rel}`, '');
      }
      for (const f of [ha.workspace, `${d}/hostagent/run`, `${d}/hostagent/bin`, hostagent.queueDir(cfg)]) {
        mkdirSync(f, { recursive: true });
      }
      symlinkSync(join(REPO, 'image', 'agent-teamclaude'), `${d}/hostagent/bin/agent-teamclaude`);
      chmodSync(ha.home, 0o700);
      writeIfChanged(hostagent.supervisorConf(cfg), hostagent.supervisord(cfg));
      writeIfChanged(`${d}/unit`, hostagent.unit(cfg));
      const applied = { t3: hostagent.t3Defaults(cfg), projects: [] };
      writeIfChanged(hostagent.appliedPath(cfg), `${JSON.stringify(applied, null, 2)}\n`);
      writeIfChanged(`${ha.home}/${hostagent.T3_SETTINGS}`, JSON.stringify(hostagent.t3Defaults(cfg)));
      expect(await plan(cfg, `${d}/unit`, true)).toEqual([]);
      const off = resolve(ONE, { cluster__data: d });
      expect(await plan(off, `${d}/unit`)).toEqual([`turn the host agent off (its files stay in ${d}/hostagent)`]);
      expect(await plan(off, `${d}/none`)).toEqual([]);
    } finally {
      done();
    }
  });
});

describe('Status', () => {
  test('a pool account counts as a sign-in', () => {
    const [home, done] = tempDir();
    try {
      expect(hostagent.signedIn(home)).toEqual({ claude: false, codex: false, gh: false });
      mkdirSync(`${home}/.config`);
      writeFileSync(
        `${home}/.config/teamclaude.json`,
        JSON.stringify({ accounts: [{ name: 'a' }, { name: 'b', provider: 'codex', disabled: true }] }),
      );
      expect(hostagent.signedIn(home)).toEqual({ claude: true, codex: false, gh: false });
    } finally {
      done();
    }
  });

  test('doctor only speaks when it is on or left behind', () => {
    const c = new Checks();
    hostagent.host.unitPath = '/nonexistent';
    hostagent.checks(resolve(ONE), c);
    expect(c.items).toEqual([]);
    spyOn(hostagent.host, 'active').mockReturnValue(true);
    spyOn(util, 'isRoot').mockReturnValue(false);
    hostagent.checks(on(), c);
    expect(c.items.map((x) => x.id)).toEqual(['host-agent', 'host-agent-home']);
    expect(c.items[0]?.ok).toBe(true);
    expect(c.items[0]?.message).toBe(`host agent: running, T3 on ${on().host_agent.address}:7181`);
  });

  test('doctor flags full access, a T3 behind its config, and paths a container can write', () => {
    const [d, done] = tempDir();
    try {
      const cfg = on({
        cluster__data: d,
        host_agent__projects: [{ name: 'Lab', path: `${d}/agents/lab` }],
      });
      spyOn(hostagent.host, 'active').mockReturnValue(true);
      spyOn(hostagent.host, 'dockerMounts').mockReturnValue([]);
      spyOn(hostagent.host, 'projects').mockReturnValue([]);
      spyOn(util, 'isRoot').mockReturnValue(true);
      const settings = `${cfg.host_agent.home}/${hostagent.T3_SETTINGS}`;
      mkdirSync(dirname(settings), { recursive: true });
      writeFileSync(
        settings,
        JSON.stringify({ defaultRuntimeMode: 'full-access', providerInstances: { codex: { enabled: false } } }),
      );
      const c = new Checks();
      hostagent.checks(cfg, c);
      const by = new Map(c.items.map((x) => [x.id, x]));
      expect(by.get('host-agent-paths')?.message).toBe(
        `host agent: left out, a container can write ${d}/agents/lab (via ${d}/agents)`,
      );
      expect(by.get('host-agent-bypass')?.ok).toBe(false);
      expect(by.get('host-agent-setup')?.message).toBe(
        'host agent: T3 lacks defaultRuntimeMode, defaultThreadEnvMode, project Lab from [host_agent]',
      );
      expect(by.get('host-agent-sign-ins')?.message).toBe('host agent: not signed in to claude, gh'); // Codex is off
    } finally {
      done();
    }
  });
});
