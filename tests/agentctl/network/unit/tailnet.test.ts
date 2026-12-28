// [auth.tailscale] https: the config and its clashes, what `tailscale serve` is asked (Linux and WSL), what is never
// touched, turning it off, the loopback relays, the firewall around the host agent's port and doctor's findings.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { hubUrls, t3FrontendAccess, withServed } from '#packages/platform/src/cluster/index.ts';
import { Plan, type UtilApi } from '#agentctl/src/core/util.ts';
import { NetworkTailnetService, serves } from '#agentctl/src/features/network/index.ts';
import { render } from '#agentctl/src/features/stacks/index.ts';
import { ONE, problems, quiet, resolve, type Sections, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

const TAILNET = ONE.replace('domain = "agents.example.com"', 'domain = "box.tail1234.ts.net"')
  .replace('hub_domain = "agents-hub.example.com"\n', '')
  .replace('owner = "sara@example.com"', 'owner = "sara@example.com"\npublish = { t3 = 7101, browser = 7102 }')
  .replace(
    'id = "idris"\nowner = "sara@example.com"',
    'id = "idris"\nowner = "sara@example.com"\npublish = { t3 = 7111 }',
  );
const ON: Sections = { auth__tailscale: { https: true }, hub__publish: 7190 };
const HOST: Sections = { host_agent__enabled: true, host_agent__port: 7181, host_agent__address: '100.64.0.7' };
const WINDOWS = '/mnt/c/Program Files/Tailscale/tailscale.exe';

const [temp, removeTemp] = tempDir();
afterAll(removeTemp);
const data = join(temp, 'data');
const units = join(temp, 'units');
beforeEach(() => {
  quiet();
  rmSync(data, { recursive: true, force: true });
  rmSync(units, { recursive: true, force: true });
});

const config = (sections: Sections = {}) => resolve(TAILNET, { ...ON, cluster__data: data, ...sections });

interface Mapping {
  proxy: string;
  funnel?: boolean;
}

// A machine's Tailscale: its mappings by port, which `serve` changes, and every command it was asked.
function machine(options: { mappings?: [number, Mapping][]; certs?: boolean; windows?: boolean; open?: boolean } = {}) {
  const mapped = new Map<number, Mapping>(options.mappings);
  const calls: string[][] = [];
  const status = () => ({
    TCP: Object.fromEntries([...mapped.keys()].map((p) => [p, { HTTPS: true }])),
    Web: Object.fromEntries(
      [...mapped].map(([p, m]) => [`box.tail1234.ts.net:${p}`, { Handlers: { '/': { Proxy: m.proxy } } }]),
    ),
    AllowFunnel: Object.fromEntries(
      [...mapped].filter(([, m]) => m.funnel).map(([p]) => [`box.tail1234.ts.net:${p}`, true]),
    ),
  });
  const rule = (chain: string, port: number): string =>
    Array.from(
      { length: chain === 'input' ? 3 : 2 },
      () => `tcp dport ${port} counter packets 0 bytes 0 drop comment "host agent T3 https: no containers"`,
    ).join('\n');
  const run = fakeRun((cmd) => {
    const args = cmd.slice(1).join(' ');
    if (cmd[0] === 'nft') return options.open ? [0, ''] : [0, rule(cmd[5] ?? '', 8181)];
    if (cmd[0] === 'systemctl') return [0, ''];
    if (args === 'status --json')
      return [
        0,
        JSON.stringify({
          BackendState: 'Running',
          CertDomains: options.certs === false ? [] : ['box.tail1234.ts.net'],
        }),
      ];
    if (args === 'serve status --json') return [0, JSON.stringify(status())];
    const off = /^serve --https=(\d+) off$/.exec(args);
    if (off) mapped.delete(Number(off[1]));
    const on = /^serve --bg --https=(\d+) (\S+)$/.exec(args);
    if (on) mapped.set(Number(on[1]), { proxy: on[2] ?? '' });
    return [0, ''];
  }, calls);
  const util: UtilApi = utilWith({
    run,
    which: (name) => Effect.succeed(!options.windows && name === 'tailscale' ? '/usr/bin/tailscale' : null),
    exists: (path) => Effect.sync(() => (path === WINDOWS ? Boolean(options.windows) : existsSync(path))),
  });
  const tailnet = NetworkTailnetService.make(util, units);
  return {
    mapped,
    calls,
    tailnet,
    ensure: (cfg: ReturnType<typeof config>, dry = false) =>
      Effect.runPromise(tailnet.ensure(cfg, new Plan(dry, util))),
    changes: () => calls.filter((c) => c.includes('serve') && !c.includes('status')),
  };
}

const state = () =>
  JSON.parse(readFileSync(join(data, 'state', 'tailnet-https.json'), 'utf8')) as Record<string, unknown>;

describe('config', () => {
  test('off unless asked: no HTTPS ports, nothing new in cluster.json', () => {
    const cfg = resolve(TAILNET, { hub__publish: 7190 });
    expect(cfg.auth).not.toHaveProperty('tailscale');
    expect(cfg).not.toHaveProperty('https_served');
    expect(serves(cfg)).toEqual([]);
  });

  test('the hub on hub_port, the frontend on its HTTPS port, every other port plus the offset', () => {
    const ports = serves(config(HOST)).map((s) => [s.from, s.https]);
    expect(ports).toEqual([
      [7190, 8443],
      [7193, 8444],
      [7101, 8101],
      [7102, 8102],
      [7111, 8111],
      [7181, 8181],
    ]);
    const moved = config({ auth__tailscale: { https: true, https_offset: 2000 } });
    expect(serves(moved).find((s) => s.from === 7101)?.https).toBe(9101);
  });

  test('a config with t3_frontend_https_port keeps that port', () => {
    expect(serves(config({ hub__t3_frontend_https_port: 9444 })).find((s) => s.from === 7193)?.https).toBe(9444);
  });

  test('refused: clashes, a mode or publishing it is not for, a name with no certificate', () => {
    const bad = (sections: Sections, text = TAILNET) => problems(text, { ...ON, ...sections });
    expect(bad({})).toBe('');
    expect(bad({ auth__tailscale: { https: true, https_offset: 9 } })).toContain('not free'); // 7102 + 9 = 7111
    expect(bad({ auth__tailscale: { https: true, https_offset: 60000 } })).toContain('not free');
    expect(bad({ auth__hub_port: 443 })).toContain('not free');
    expect(bad({ auth__hub_port: 8101 })).toContain('not free');
    expect(bad({ hub__publish: 0 })).toContain('[auth.tailscale] https is for');
    expect(bad({ auth__tailscale: { https: 'yes' } })).toContain('https must be true or false');
    expect(bad({}, TAILNET.replace('box.tail1234.ts.net', 'box.lan'))).toContain('ending in ".ts.net"');
    expect(bad({}, TAILNET.replace('publish = { t3 = 7111 }', ''))).toContain('[auth.tailscale] https is for');
  });

  test('links are https only for what is served', () => {
    const cfg = config();
    expect(hubUrls(cfg).full).toBe('http://box.tail1234.ts.net:7190');
    expect(t3FrontendAccess(cfg).url).toBe('http://box.tail1234.ts.net:7193');
    const served = { ...cfg, https_served: { '7190': 8443, '7193': 8444 } };
    expect(hubUrls(served)).toEqual({
      url: 'https://box.tail1234.ts.net:8443',
      full: 'https://box.tail1234.ts.net:8443',
    });
    expect(t3FrontendAccess(served).url).toBe('https://box.tail1234.ts.net:8444');
  });
});

describe('tailscale serve', () => {
  test('Linux: serves each port to loopback, never a funnel, and records what it added', async () => {
    const m = machine();
    const served = await m.ensure(config());
    expect(served).toEqual({ '7190': 8443, '7193': 8444, '7101': 8101, '7102': 8102, '7111': 8111 });
    expect(m.changes().map((c) => c.join(' '))).toContain('tailscale serve --bg --https=8101 http://127.0.0.1:7101');
    expect(m.calls.flat()).not.toContain('funnel');
    expect(state()['served']).toEqual(served);
    m.calls.length = 0;
    expect(await m.ensure(config())).toEqual(served);
    expect(m.changes()).toEqual([]);
  });

  test("WSL: the Windows tailscale.exe, and a relay where a port doesn't listen on loopback", async () => {
    const m = machine({ windows: true });
    await m.ensure(config({ cluster__publish_address: '100.64.0.7' }));
    expect(m.changes()[0]?.[0]).toBe(WINDOWS);
    expect(m.mapped.get(8101)?.proxy).toBe('http://127.0.0.1:7101');
    expect(readFileSync(join(units, 'agentlab-https-7101.socket'), 'utf8')).toContain('ListenStream=127.0.0.1:7101\n');
    expect(readFileSync(join(units, 'agentlab-https-7101.service'), 'utf8')).toContain(
      'systemd-socket-proxyd 100.64.0.7:7101\n',
    );
  });

  test('a port that answers something else is left alone, and so is a funnel', async () => {
    const other: [number, Mapping][] = [
      [8443, { proxy: 'http://127.0.0.1:3000' }],
      [8101, { proxy: 'http://127.0.0.1:7101', funnel: true }],
    ];
    const m = machine({ mappings: other });
    const served = await m.ensure(config());
    expect(served).not.toHaveProperty('7190');
    expect(served).not.toHaveProperty('7101');
    expect(served).toHaveProperty('7102');
    expect(m.mapped.get(8443)?.proxy).toBe('http://127.0.0.1:3000');
    expect(m.changes().some((c) => c.some((a) => a === '--https=8443' || a === '--https=8101'))).toBe(false);
  });

  test('turned off: only what agentlab added goes', async () => {
    const m = machine({ mappings: [[443, { proxy: 'http://127.0.0.1:3000', funnel: true }]] });
    await m.ensure(config(HOST));
    // one agentlab added, then taken over by another app
    m.mapped.set(8111, { proxy: 'http://127.0.0.1:4000' });
    expect(await m.ensure(resolve(TAILNET, { hub__publish: 7190, cluster__data: data, ...HOST }))).toEqual({});
    expect([...m.mapped.keys()]).toEqual([443, 8111]);
    expect(readdirSync(units)).toEqual([]);
  });

  test('turned off with the old key: the hub and the frontend keep their HTTPS ports', async () => {
    const m = machine();
    await m.ensure(config({ hub__t3_frontend_https_port: 8444 }));
    await m.ensure(resolve(TAILNET, { hub__publish: 7190, cluster__data: data, hub__t3_frontend_https_port: 8444 }));
    expect([...m.mapped.keys()].sort((a, b) => a - b)).toEqual([8443, 8444]);
  });

  test('never switched on: Tailscale is not even asked', async () => {
    const m = machine();
    expect(await m.ensure(resolve(TAILNET, { hub__publish: 7190, cluster__data: data }))).toEqual({});
    expect(m.calls).toEqual([]);
  });

  test('no certificates yet: nothing is served', async () => {
    const m = machine({ certs: false });
    expect(await m.ensure(config())).toEqual({});
    expect(m.changes()).toEqual([]);
  });

  test('a dry run changes nothing', async () => {
    const m = machine();
    await m.ensure(config(HOST), true);
    expect(m.changes()).toEqual([]);
    expect(existsSync(units)).toBe(false);
    expect(existsSync(join(data, 'state'))).toBe(false);
  });

  test("doctor's findings: what is served, what is not and what sits on the port", async () => {
    const m = machine({ mappings: [[8102, { proxy: 'http://127.0.0.1:3000' }]] });
    await m.ensure(config());
    m.mapped.delete(8111);
    const found = await Effect.runPromise(m.tailnet.findings(config(), 'tailscale', true));
    const by = Object.fromEntries(found.map(([id, ok, message, fix]) => [id, { ok, message, fix }]));
    expect(by['tailnet-https-7101']?.ok).toBe(true);
    expect(by['tailnet-https-7111']).toMatchObject({ ok: false, fix: 'agentctl apply' });
    expect(by['tailnet-https-7102']?.message).toContain('http://127.0.0.1:3000');
  });
});

describe('plain http off', () => {
  const OFF: Sections = { auth__tailscale: { https: true, http: false }, cluster__publish_address: '100.64.0.7' };
  const ALL = { '7190': 8443, '7193': 8444, '7101': 8101, '7102': 8102, '7111': 8111 };
  const off = (ports: Record<string, number> = ALL) => withServed(config(OFF), ports);

  test('serve leads straight to loopback and the relays go', async () => {
    const m = machine();
    await m.ensure(config({ cluster__publish_address: '100.64.0.7' }));
    expect(readdirSync(units)).not.toEqual([]);
    expect(await m.ensure(off())).toEqual(ALL);
    expect(readdirSync(units)).toEqual([]);
    expect(m.mapped.get(8101)?.proxy).toBe('http://127.0.0.1:7101');
  });

  test('certificates turned off: nothing counts as served, so plain http comes back', async () => {
    const m = machine();
    await m.ensure(off());
    const lost = machine({ mappings: [...m.mapped], certs: false });
    expect(await lost.ensure(off())).toEqual({});
  });

  test('doctor names a port reachable on neither, and one whose plain http stays on', async () => {
    const m = machine({ mappings: [[8101, { proxy: 'http://127.0.0.1:3000' }]] });
    const said = async (cfg: ReturnType<typeof config>) =>
      (await Effect.runPromise(m.tailnet.findings(cfg, 'tailscale', false))).find(
        ([id]) => id === 'tailnet-https-7101',
      );
    expect(await said(off())).toEqual([
      'tailnet-https-7101',
      false,
      'port 7101 is reachable on neither: plain http is off and HTTPS does not serve it on https://box.tail1234.ts.net:8101',
      expect.stringContaining('agentctl apply'),
    ]);
    expect((await said(off({})))?.[2]).toContain('so its plain http stays on');
  });
});

describe("the host agent's HTTPS port", () => {
  test('a relay on loopback to its tailnet address, only behind the firewall', async () => {
    const m = machine();
    expect(await m.ensure(config(HOST))).toHaveProperty('7181', 8181);
    expect(m.mapped.get(8181)?.proxy).toBe('http://127.0.0.1:7181');
    expect(existsSync(join(units, 'agentlab-https-7181.socket'))).toBe(true);
  });

  test('left out while the loaded firewall does not keep containers off it', async () => {
    const m = machine({ open: true });
    const served = await m.ensure(config(HOST));
    expect(served).not.toHaveProperty('7181');
    expect(served).toHaveProperty('7101');
    expect(m.mapped.has(8181)).toBe(false);
    expect(existsSync(join(units, 'agentlab-https-7181.socket'))).toBe(false);
  });

  test('the firewall keeps every container off it, and agents off every HTTPS port', () => {
    const rules = render.firewall(config(HOST));
    for (const bridge of ['docker0', 'br-*', 'al-*'])
      expect(rules).toContain(`iifname "${bridge}" tcp dport 8181 counter drop`);
    expect(rules).toContain('ip daddr 100.64.0.0/10 tcp dport 8181 counter drop');
    expect(rules).toContain('ip6 daddr fd7a:115c:a1e0::/48 tcp dport 8181 counter drop');
    expect(rules).toContain(
      'ip saddr @agents ip daddr 100.64.0.0/10 tcp dport { 8443, 8444, 8101, 8102, 8111, 8181 } counter drop',
    );
    expect(render.firewall(resolve(TAILNET, { hub__publish: 7190, ...HOST }))).not.toContain('https');
  });

  test('the install step leaves the published ports to apply', () => {
    expect(render.tailnetServes(config({ hub__t3_frontend_https_port: 8444 }))).toEqual([]);
  });
});
