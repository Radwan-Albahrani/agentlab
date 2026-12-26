// T3 Connect (T3's cloud relay, which skips the gate): what [t3] connect and an agent's own t3_connect allow, the policy
// file and mount each agent gets, the firewall rule, and the agent image's own files.
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import { Effect } from 'effect';
import { t3ConnectFor } from '@agentlab/platform/cluster';
import { render, type StacksRenderService } from '#agentctl/src/features/stacks/index.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { at, BASE, problems, quiet, resolve } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';

beforeAll(() => {
  quiet();
});

afterEach(() => {
  quiet();
});

const REPO = `${import.meta.dir}/../../../..`;
const image = (name: string): string => readFileSync(`${REPO}/image/${name}`, 'utf8');
const rendering: typeof StacksRenderService.Service = stacksOver(utilWith()).render;
const off = (): config.Cluster => resolve(BASE, { t3__connect: false });
const remote = (): config.Cluster => resolve(BASE, { t3__connect: true });
const publishing = (): config.Cluster => resolve(BASE, { t3__connect: 'publish' });
// BASE with sara's own setting over the cluster's
const saraSet = (own: string, everyone: boolean | string): config.Cluster =>
  resolve(BASE.replace('id = "sara"', `id = "sara"\nt3_connect = ${own}`), { t3__connect: everyone });

const volumesOf = (cfg: config.Cluster, i: number): unknown =>
  at(Effect.runSync(rendering.agent(cfg, cfg.agents[i] as config.AgentCfg)), 'services', 'agent', 'volumes');
const envOf = (cfg: config.Cluster, i: number): unknown =>
  at(
    Effect.runSync(rendering.agent(cfg, cfg.agents[i] as config.AgentCfg)),
    'services',
    'agent',
    'environment',
    'AGENTLAB_T3_CONNECT',
  );
const tunnelRule = (cfg: config.Cluster): string =>
  render
    .firewall(cfg)
    .split('\n')
    .find((l) => l.includes('th dport 7844 counter drop')) ?? '';

describe('[t3] connect', () => {
  test('allows notifications only unless the cluster says otherwise, and says so in cluster.json', () => {
    expect(resolve(BASE).t3.connect).toBe('publish');
    expect(off().t3.connect).toBe(false);
    expect(remote().t3.connect).toBe(true);
    const json = JSON.parse(config.toJson(resolve(BASE))) as { t3: { connect: string } };
    expect(json.t3).toEqual({ connect: 'publish' });
  });

  test('takes true, false or "publish" only, and no other key', () => {
    for (const bad of ['yes', 1, 'true']) expect(problems(BASE, { t3__connect: bad })).toContain('[t3] connect');
    expect(problems(BASE, { t3__relay: true })).toContain("unknown key 'relay'");
  });

  test('an agent’s own t3_connect goes over the cluster’s, for that agent alone', () => {
    const cfg = saraSet('true', false);
    expect(cfg.agents.map((a) => t3ConnectFor(cfg, a))).toEqual([true, false]);
    expect(problems(BASE.replace('id = "sara"', 'id = "sara"\nt3_connect = "on"'))).toContain('t3_connect must be');
  });
});

describe('the policy T3 reads at its start', () => {
  test('turns T3 Connect off and manages nothing else, or manages nothing at all', () => {
    expect(JSON.parse(render.t3Policy(false))).toEqual({
      schemaVersion: 1,
      organization: 'agentlab',
      limits: { connect: false },
    });
    expect(JSON.parse(render.t3Policy(true))).toEqual({ schemaVersion: 1, organization: 'agentlab' });
    expect(JSON.parse(render.t3Policy('publish'))).toEqual({
      schemaVersion: 1,
      organization: 'agentlab (remote access off)',
    });
  });

  test('all are rendered, and each agent mounts read-only the one it may use', () => {
    const files = Effect.runSync(rendering.allFiles(off()));
    expect(files.get('t3-off/policy.json')).toBe(render.t3Policy(false));
    expect(files.get('t3-open/policy.json')).toBe(render.t3Policy(true));
    expect(files.get('t3-publish/policy.json')).toBe(render.t3Policy('publish'));
    const cfg = saraSet('"publish"', false);
    expect(volumesOf(cfg, 0)).toContain(`${cfg.data}/rendered/t3-publish:/etc/t3code:ro`);
    expect(volumesOf(cfg, 1)).toContain(`${cfg.data}/rendered/t3-off:/etc/t3code:ro`);
  });

  test('reaches each container as its own environment, so the next apply recreates only those that changed', () => {
    expect([envOf(off(), 0), envOf(remote(), 0), envOf(publishing(), 0)]).toEqual(['', '1', 'publish']);
    const one = saraSet('true', 'publish');
    expect([envOf(one, 0), envOf(one, 1)]).toEqual(['1', 'publish']);
    const same = publishing();
    expect(volumesOf(one, 1)).toEqual(volumesOf(same, 1));
    expect(envOf(one, 1)).toBe(envOf(same, 1));
  });
});

describe('one person’s own setting, either way', () => {
  const mount = (cfg: config.Cluster, i: number, folder: string): void => {
    expect(volumesOf(cfg, i)).toContain(`${cfg.data}/rendered/${folder}:/etc/t3code:ro`);
  };

  test('off for one while everyone else has notifications: the deny policy, no link to make, the port shut', () => {
    const cfg = saraSet('false', 'publish');
    expect([envOf(cfg, 0), envOf(cfg, 1)]).toEqual(['', 'publish']);
    mount(cfg, 0, 't3-off');
    mount(cfg, 1, 't3-publish');
    expect(tunnelRule(cfg)).toContain('ip saddr @agents meta');
  });

  test('more for one while everyone else is off: the others keep the deny policy', () => {
    for (const [own, env] of [
      ['"publish"', 'publish'],
      ['true', '1'],
    ] as const) {
      const cfg = saraSet(own, false);
      expect([envOf(cfg, 0), envOf(cfg, 1)]).toEqual([env, '']);
      mount(cfg, 0, own === 'true' ? 't3-open' : 't3-publish');
      mount(cfg, 1, 't3-off');
      expect(tunnelRule(cfg)).not.toBe('');
    }
  });

  test('a person added later follows everyone', () => {
    const added = `${BASE.replace('id = "sara"', 'id = "sara"\nt3_connect = false')}
[[agents]]
id = "kim"
owner = "kim@example.com"
`;
    for (const everyone of [false, 'publish', true] as const) {
      const cfg = resolve(added, { t3__connect: everyone });
      const kim = cfg.agents.find((a) => a.id === 'kim') as config.AgentCfg;
      expect(t3ConnectFor(cfg, kim)).toBe(everyone);
    }
  });
});

describe('the firewall', () => {
  test('stops every agent reaching the tunnel (port 7844, TCP and UDP) with off or notifications only', () => {
    for (const cfg of [off(), publishing()]) {
      const line = tunnelRule(cfg);
      expect(line).toContain('ip saddr @agents meta l4proto { tcp, udp }');
      const rules = render.firewall(cfg);
      expect(rules.indexOf(line)).toBeGreaterThan(rules.indexOf('chain forward'));
    }
    expect(render.firewall(publishing())).toBe(render.firewall(off()));
    expect(render.firewall(remote())).not.toContain('7844');
  });

  test('opens the port for an agent allowed remote access, and for no other', () => {
    for (const everyone of [false, 'publish']) {
      const cfg = saraSet('true', everyone);
      expect(tunnelRule(cfg)).toContain(
        `ip saddr @agents ip saddr != { ${config.agentIp(cfg.agents[0] as config.AgentCfg)} } meta`,
      );
    }
    const closed = saraSet('false', true);
    const idris = config.agentIp(closed.agents[1] as config.AgentCfg);
    expect(tunnelRule(closed)).toContain(`ip saddr != { ${idris} }`);
    expect(tunnelRule(closed)).not.toContain(config.agentIp(closed.agents[0] as config.AgentCfg));
  });

  test('changes nothing else in the rules', () => {
    const lines = (cfg: config.Cluster) => render.firewall(cfg).split('\n');
    const closed = lines(off()).filter((l) => !l.includes('7844'));
    expect(closed).toEqual(lines(remote()));
  });
});

describe('the agent image', () => {
  test('ships T3’s policy, root-owned and read-only to the agent: T3 Connect off, nothing else', () => {
    expect(JSON.parse(image('t3-policy.json'))).toEqual(JSON.parse(render.t3Policy(false)));
    const dockerfile = image('Dockerfile');
    expect(dockerfile).toContain('COPY --chmod=644 image/t3-policy.json /etc/t3code/policy.json');
    expect(dockerfile).toMatch(/install -d -m 755 [^\n]*\/etc\/t3code /);
    // the COPY and the folder come before the image drops to the agent user, and nothing hands it the file
    const policy = dockerfile.indexOf('/etc/t3code/policy.json');
    expect(policy).toBeGreaterThan(0);
    expect(policy).toBeLessThan(dockerfile.indexOf('\nUSER agent'));
    expect(dockerfile).not.toMatch(/chown[^\n]*\/etc\/t3code/);
    expect(dockerfile).not.toMatch(/NOPASSWD:[^\n]*(t3|\/etc\/t3code)/);
  });

  test('runs the watch that revokes T3 Connect’s devices and reports to the hub', () => {
    expect(image('Dockerfile')).toContain('image/agent-t3-connect');
    expect(image('supervisord.conf')).toContain("[program:t3-connect]\ncommand=bash -lc 'exec agent-t3-connect'");
    expect(statSync(`${REPO}/image/agent-t3-connect`).mode & 0o111).not.toBe(0);
  });

  test('keeps the T3 server’s own start as it was', () => {
    expect(image('supervisord.conf')).toContain(
      "[program:t3]\ncommand=nice -n 10 bash -lc 'exec t3 serve --host 0.0.0.0 --port 3773'",
    );
  });
});
