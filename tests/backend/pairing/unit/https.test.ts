// Published ports with tailnet HTTPS: which address each link gets by the name the page was opened on, the pass that
// takes "Open T3" from the short name to the full one, and no HSTS on the port `tailscale serve` leads to.
import { describe, expect, test } from 'bun:test';
import { agentEnv } from '#backend/src/core/utils/agent-env.ts';
import { publicUrl } from '#backend/src/features/agent-settings/index.ts';
import { links } from '#backend/src/features/agents/index.ts';
import { editCluster, proved, testHub, useMode } from '#tests/backend/support/hub/harness.ts';

const FULL = 'box.tail1234.ts.net';
const SERVED = { '7190': 8443, '7101': 8101, '7103': 8103 };

function hubOnTailnet() {
  const t = testHub({ HUB_PUBLISHED_OWNER: 'sara@example.com' });
  useMode(t, 'tailscale');
  editCluster(t, (conf) => {
    conf['domain'] = FULL;
    conf['short_host'] = 'box';
    (conf['hub'] as { publish: number }).publish = 7190;
    conf['https_served'] = SERVED;
    for (const a of conf['agents'] as { id: string; publish: Record<string, number> }[])
      if (a.id === 'sara') a.publish = { t3: 7101, terminal: 7103, files: 7104 };
  });
  const app = t.hub.hub.server({ published: true });
  const get = (path: string, headers: Record<string, string>) => app.inject({ method: 'GET', url: path, headers });
  return { t, get };
}

describe('links', () => {
  test('https on the full name from the full or short name, where served; http as before elsewhere', () => {
    const { t } = hubOnTailnet();
    const c = t.hub.cluster();
    for (const host of [FULL, 'box']) {
      const l = links(c, 'sara', host);
      expect(l.chat).toBe(`https://${FULL}:8101/`);
      expect(l.terminal).toBe(`https://${FULL}:8103/_agentlab/terminal/`);
      expect(l.files).toBe('http://box:7104/_agentlab/files/'); // not served: it keeps working over http
    }
    expect(links(c, 'sara', '192.0.2.5').chat).toBe('http://192.0.2.5:7101/');
  });

  test("an agent's own links follow the same rule", () => {
    const env = agentEnv({
      AGENTLAB_DOMAIN: FULL,
      AGENTLAB_PUBLISHED: 't3=7101,browser=7102',
      AGENTLAB_PUBLISHED_HUB: '7190',
      AGENTLAB_PUBLISHED_HTTPS: 'browser=8102,hub=8443',
    });
    expect(publicUrl(env, 'browser', `${FULL}:8102`)).toBe(`https://${FULL}:8102`);
    expect(publicUrl(env, 'hub', 'box:7190')).toBe(`https://${FULL}:8443`);
    expect(publicUrl(env, 'browser', '192.0.2.5:7102')).toBe('http://192.0.2.5:7102');
    expect(publicUrl(env, 't3', 'box')).toBe('http://box:7101');
  });
});

describe('plain http off', () => {
  const closed = () => {
    const made = hubOnTailnet();
    editCluster(made.t, (conf) => {
      conf['http_off'] = [7101, 7103, 7104];
    });
    return made;
  };

  test('its links are https on the full name from every page; a port HTTPS does not serve keeps http', () => {
    const { t } = closed();
    for (const host of ['192.0.2.5', 'localhost', 'box']) {
      const l = links(t.hub.cluster(), 'sara', host);
      expect(l.chat).toBe(`https://${FULL}:8101/`);
      expect(l.terminal).toBe(`https://${FULL}:8103/_agentlab/terminal/`);
      expect(l.files).toBe(`http://${host}:7104/_agentlab/files/`);
    }
    expect(links(t.hub.cluster(), 'sara', '').chat).toBe(`https://${FULL}:8101/`);
  });

  test("an agent's own links too", () => {
    const env = agentEnv({
      AGENTLAB_DOMAIN: FULL,
      AGENTLAB_PUBLISHED: 't3=7101,browser=7102',
      AGENTLAB_PUBLISHED_HTTPS: 't3=8101,browser=8102',
      AGENTLAB_HTTPS_ONLY: 't3',
    });
    for (const host of ['192.0.2.5:7101', '']) expect(publicUrl(env, 't3', host)).toBe(`https://${FULL}:8101`);
    expect(publicUrl(env, 'browser', '192.0.2.5:7102')).toBe('http://192.0.2.5:7102');
  });

  test('"Open T3" from a LAN address goes through the https hub', async () => {
    const { get } = closed();
    const r = await get('/api/agents/sara/t3?to=/x', { host: '192.0.2.5:7190' });
    expect(new URL(String(r.headers['location'])).origin).toBe(`https://${FULL}:8443`);
  });
});

describe('open T3', () => {
  test('from the full name it goes straight to the https address', async () => {
    const { get } = hubOnTailnet();
    const r = await get('/api/agents/sara/t3?to=/x', { host: `${FULL}:8443`, 'x-forwarded-proto': 'https' });
    expect(r.statusCode).toBe(302);
    expect(r.headers['location']).toBe(`https://${FULL}:8101/x`);
    expect(r.headers).not.toHaveProperty('strict-transport-security');
  });

  test('from the short name it passes through the https hub, which takes the pass and nothing forged', async () => {
    const { get } = hubOnTailnet();
    const first = await get('/api/agents/sara/t3?to=/x', { host: 'box:7190' });
    const onward = new URL(String(first.headers['location']));
    expect(onward.origin).toBe(`https://${FULL}:8443`);
    expect(first.headers).not.toHaveProperty('set-cookie'); // it would be the short name's
    const second = { host: `${FULL}:8443`, 'x-forwarded-proto': 'https', 'sec-fetch-site': 'cross-site' };
    const path = `${onward.pathname}${onward.search}`;
    const r = await get(path, second);
    expect(r.statusCode).toBe(302);
    expect(r.headers['location']).toBe(`https://${FULL}:8101/x`);
    expect((await get(path.replace('to=%2Fx', 'to=%2Fy'), second)).statusCode).toBe(403);
    expect((await get('/api/agents/sara/t3?to=/x', second)).statusCode).toBe(403);
  });

  test('a LAN address stays on http', async () => {
    const { get } = hubOnTailnet();
    const r = await get('/api/agents/sara/t3?to=/x', { host: '192.0.2.5:7190' });
    expect(r.headers['location']).toBe('http://192.0.2.5:7101/x');
  });

  test('the sign-in proof still works behind the edge, with its HSTS', async () => {
    const { t } = hubOnTailnet();
    const r = await t.app.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { ...proved('sara@example.com'), 'x-forwarded-proto': 'https' },
    });
    expect(r.headers).toHaveProperty('strict-transport-security');
  });
});
