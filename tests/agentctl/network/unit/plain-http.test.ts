// [auth.tailscale] http and tailscale_http: which published ports leave the network's address for loopback, only ever
// once HTTPS serves them, and what containers are refused either way.
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { httpRefusal, publicCluster, withHostAgent, withServed } from '@agentlab/platform/cluster';
import { serves } from '#agentctl/src/features/network/index.ts';
import { render } from '#agentctl/src/features/stacks/index.ts';
import type * as config from '#tests/agentctl/support/config.ts';
import { ONE, problems, quiet, resolve, type Sections } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';

beforeAll(() => {
  quiet();
});
afterEach(() => {
  quiet();
});

const TAILNET = ONE.replace('domain = "agents.example.com"', 'domain = "box.tail1234.ts.net"')
  .replace('hub_domain = "agents-hub.example.com"\n', '')
  .replace('owner = "sara@example.com"', 'owner = "sara@example.com"\npublish = { t3 = 7101, files = 7105 }')
  .replace(
    'id = "idris"\nowner = "sara@example.com"',
    'id = "idris"\nowner = "sara@example.com"\npublish = { t3 = 7111 }',
  );
const BASE: Sections = { hub__publish: 7190, cluster__publish_address: '0.0.0.0' };
const HOST: Sections = { host_agent__enabled: true, host_agent__port: 7181 };
const ON: Sections = { ...BASE, auth__tailscale: { https: true } };
const OFF: Sections = { ...BASE, auth__tailscale: { https: true, http: false } };
const SERVED = { '7190': 8443, '7193': 8444, '7101': 8101, '7105': 8105, '7111': 8111, '7181': 8181 };
const SARA_OFF = TAILNET.replace('id = "sara"', 'id = "sara"\ntailscale_http = false');

const rendering = stacksOver(utilWith()).render;
const served = (sections: Sections, text = TAILNET, ports: Record<string, number> = SERVED): config.Cluster =>
  withServed(resolve(text, { ...HOST, ...sections }), ports);
// every published mapping of every stack, as "address:port"
const listening = (cfg: config.Cluster): string[] =>
  [...Effect.runSync(rendering.allFiles(cfg))]
    .filter(([path]) => path.startsWith('compose/'))
    .flatMap(([, text]) => [...text.matchAll(/([\d.]+:7\d{3}):\d+/g)].map((m) => m[1] ?? ''))
    .sort();
const on = ['0.0.0.0:7101', '0.0.0.0:7105', '0.0.0.0:7111', '0.0.0.0:7190', '0.0.0.0:7193'];

describe('plain http', () => {
  test('stays on by default: nothing new in cluster.json, every port on publish_address', () => {
    const cfg = served(ON);
    expect(cfg).not.toHaveProperty('http_off');
    expect(cfg.auth.tailscale).not.toHaveProperty('http');
    expect(listening(cfg)).toEqual(on);
    expect(cfg.host_agent.address).toBe('0.0.0.0');
    expect(JSON.stringify([...Effect.runSync(rendering.allFiles(cfg))])).not.toContain('AGENTLAB_HTTPS_ONLY');
  });

  test('off for everyone: the hub, the desktop page, each agent and the host agent listen on loopback alone', () => {
    const cfg = served(OFF);
    expect(listening(cfg)).toEqual(on.map((p) => p.replace('0.0.0.0', '127.0.0.1')));
    expect(cfg.host_agent.address).toBe('127.0.0.1');
    expect(serves(cfg).every((s) => !s.relay)).toBe(true);
  });

  test('off for one agent: its ports alone, and it is told to link them over https', () => {
    const cfg = served(ON, SARA_OFF);
    expect(cfg.http_off).toEqual([7101, 7105]);
    expect(listening(cfg)).toEqual(on.map((p) => (/710[15]/.test(p) ? p.replace('0.0.0.0', '127.0.0.1') : p)).sort());
    const compose = Effect.runSync(rendering.allFiles(cfg)).get('compose/agentlab-agent-sara/docker-compose.yml');
    expect(compose).toMatch(/AGENTLAB_HTTPS_ONLY: ['"]?files,t3['"]?\n/);
    expect(cfg.host_agent.address).toBe('0.0.0.0');
  });

  test('the host agent follows its own setting, and an explicit address wins over both', () => {
    const own = served({ ...ON, host_agent__tailscale_http: false });
    expect([own.host_agent.address, own.http_off]).toEqual(['127.0.0.1', [7181]]);
    expect(served({ ...OFF, host_agent__tailscale_http: true }).host_agent.address).toBe('0.0.0.0');
    const set = served({ ...OFF, host_agent__address: '100.64.0.7' });
    expect(set.host_agent.address).toBe('100.64.0.7');
    expect(set.http_off).not.toContain(7181);
  });

  test('a port HTTPS does not serve keeps plain http, so it is never reachable on neither', () => {
    const cfg = served(OFF, TAILNET, { '7190': 8443 });
    expect(listening(cfg)).toEqual(on.map((p) => p.replace('0.0.0.0:7190', '127.0.0.1:7190')).sort());
    expect(cfg.host_agent.address).toBe('0.0.0.0');
  });

  test('refused when read with HTTPS off', () => {
    for (const [sections, where] of [
      [{ auth__tailscale: { http: false } }, '[auth.tailscale] http = false needs'],
      [{ ...HOST, host_agent__tailscale_http: false }, '[host_agent] tailscale_http = false needs'],
    ] as const) {
      expect(problems(TAILNET, { ...BASE, ...sections })).toContain(where);
    }
    expect(problems(SARA_OFF, BASE)).toContain('[[agents]] (sara) tailscale_http = false needs');
    expect(problems(TAILNET, { ...ON, auth__tailscale: { https: true, http: 'no' } })).toContain(
      'http must be true or false',
    );
  });

  test('switching off is refused until HTTPS serves every port it would close', () => {
    const view = (cfg: config.Cluster) => withHostAgent(publicCluster(cfg), publicCluster(cfg));
    const some = view(served(ON, TAILNET, { '7190': 8443, '7193': 8444, '7101': 8101, '7105': 8105 }));
    expect(httpRefusal(some, '', 'off')).toBe(
      'HTTPS isn’t serving idris’s t3, host’s t3 yet, so turning plain http off would lock you out.',
    );
    expect(httpRefusal(some, 'sara', 'off')).toBe('');
    expect(httpRefusal(some, 'host', 'off')).toContain('host’s t3');
    expect(httpRefusal(some, '', 'on')).toBe('');
    expect(httpRefusal(view(served(ON)), '', 'off')).toBe('');
  });

  test('containers are refused the same ports with plain http off as with it on', () => {
    expect(render.firewall(served(OFF))).toBe(render.firewall(served(ON)));
    expect(render.firewall(served(OFF))).toContain('"host agent T3: no containers"');
    expect(render.firewall(served(OFF))).toContain('fib daddr type local tcp dport 7181 counter drop');
  });
});
