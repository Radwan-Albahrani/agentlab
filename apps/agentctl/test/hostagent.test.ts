// Ported from cli/tests/test_hostagent.py: the host agent's config, rendering, apply and status.
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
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
      expect(changes).toContain(`write ${hostagent.UNIT}`);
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
      writeIfChanged(hostagent.supervisorConf(cfg), hostagent.supervisord(cfg));
      writeIfChanged(`${d}/unit`, hostagent.unit(cfg));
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
  });
});
