import { expect, test } from '@playwright/test';
import { group, guard, opened, settled, shotName, shots, withHostAgent } from './support';

// a handler passing a request through to the hub may still run as the test ends: let it finish before the page goes
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));

// Agents: the list, an agent's page and its parts (devices, sign-ins), setting one up, and who sees what.

test('the agents list: each with what it is doing, opening its page @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/agents');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByText('3 of 3 agents online')).toBeVisible();
  await expect(main.getByRole('link', { name: /^admin .*Waiting on you/ })).toHaveAttribute('href', '/agents/admin');
  await main.getByRole('link', { name: /^sara/ }).click();
  await expect(page).toHaveURL(/\/agents\/sara$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('sara');
});

test('a paused agent’s card opens its paused chats, each saying who continues it (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const at = Math.trunc(Date.now() / 1000);
  const idle = { chat: '', running: 0, background: 0, waiting: 0, done: 0, failed: 0, recovered: 0 };
  await page.route(/\/api\/now$/, (route) =>
    route.fulfill({ json: { agents: [{ ...idle, name: 'admin', limited: 2, resumesAt: at + 3600 }], at } }),
  );
  const chat = { stopped: at - 600, resets_at: at + 3600, background: false, nudge: null };
  await page.route(/\/api\/agents\/admin\/paused$/, (route) =>
    route.fulfill({
      json: {
        chats: [
          {
            ...chat,
            thread: 'mcp:r1',
            title: 'Review example/app#12',
            run: 'r1',
            by: 'companion',
            companion: 'Scout',
            background: true,
            link: '',
          },
          {
            ...chat,
            thread: 't2',
            title: 'Tidy the release notes',
            run: 'r2',
            by: 'you',
            companion: '',
            link: 't3code://threads/e/t2',
          },
        ],
      },
    }),
  );
  await page.goto('/agents');
  await settled(page);
  const card = page.getByRole('main').getByRole('link', { name: /^admin .*Waiting on someone/ });
  await expect(card).toHaveAttribute('href', '/agents/admin#restarts');
  await card.click();
  await expect(page).toHaveURL(/\/agents\/admin#restarts$/);
  const paused = group(page, 'Paused · 2');
  await expect(paused).toContainText('Scout continues it');
  await expect(paused).toContainText('Nobody continues it: continue it yourself');
  await expect(paused.getByRole('link', { name: 'Open' })).toHaveAttribute('href', 't3code://threads/e/t2');
  await expect(page.getByText('Nothing paused now')).toHaveCount(0);
});

test('an agent page opens its chat, terminal, files and browser through the hub, and its companions @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/agents/admin');
  await settled(page);
  const open = page.getByRole('main').getByRole('navigation', { name: 'Open' });
  const via = (next: string) => new RegExp(`/_agentlab/view/admin\\?next=${next.replace(/[/?]/g, String.raw`\$&`)}$`);
  await expect(open.getByRole('link', { name: 'Chat' })).toHaveAttribute('href', via('/'));
  await expect(open.getByRole('link', { name: 'Terminal' })).toHaveAttribute('href', via('/_agentlab/terminal/'));
  await expect(open.getByRole('link', { name: 'Files' })).toHaveAttribute('href', via('/_agentlab/files/'));
  // the live browser view, while a browser is open
  await expect(open.getByRole('link', { name: 'Browser' })).toHaveAttribute('href', via('/_agentlab/accounts/browser'));
  await group(page, 'Companions')
    .getByRole('link', { name: /^Scout/ })
    .click();
  await expect(page).toHaveURL(/\/companions\/scout$/);
});

test('sign-ins: AI accounts, the account pool, tools, connectors and the environment in one page @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/agents/admin');
  await settled(page);
  await group(page, 'Settings')
    .getByRole('link', { name: /^Sign-ins and connectors/ })
    .click();
  await expect(page).toHaveURL(/\/agents\/admin\/accounts$/);
  await settled(page);
  await expect(group(page, 'AI accounts')).toContainText(/Claude\s*signed in as admin@example\.com/);
  await expect(group(page, 'Account pool')).toContainText('Upstream rejected its refresh token');
  await expect(group(page, /^Connectors/)).toContainText('Linear');
  await expect(group(page, /^Environment/)).toContainText('EXAMPLE_TOKEN');
  // a value never shows whole
  await expect(group(page, /^Environment/)).not.toContainText('example-secret');
});

test('pair the T3 app: a name, then a QR code and link that expires; or why it cannot (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  let answer: Record<string, unknown> = {
    available: true,
    kind: 'app',
    url: 'https://admin-t3.example.com/pair#token=t',
    expires: new Date(Date.now() + 600_000).toISOString(),
    id: 'p',
  };
  const asked: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/pair$/, (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: answer } });
  });
  await page.goto('/agents/admin');
  await settled(page);
  await group(page, 'Settings')
    .getByRole('link', { name: /^Devices/ })
    .click();
  await expect(page).toHaveURL(/\/agents\/admin#devices$/);
  await expect(page.getByRole('main')).toContainText('iPhone');
  await page.getByRole('main').getByRole('button', { name: 'Pair the T3 app' }).click();
  const naming = await opened(page.getByRole('dialog', { name: 'Pair the T3 app' }));
  await naming.getByRole('textbox', { name: 'Device name' }).fill('Laptop');
  await naming.getByRole('button', { name: 'Make a code' }).click();
  await expect.poll(() => asked).toEqual([expect.objectContaining({ kind: 'app', label: 'Laptop' })]);
  const code = page.getByRole('dialog', { name: 'Pairing code' });
  await expect(code.getByRole('img', { name: 'Pairing code for the T3 app' })).toBeVisible();
  await expect(code).toContainText(/Expires in \d+ min/);
  await page.keyboard.press('Escape');
  await expect(code).toBeHidden();
  answer = { available: false, reason: 'No pair_domain on this cluster.' };
  await page.getByRole('main').getByRole('button', { name: 'Pair the T3 app' }).click();
  await (await opened(naming)).getByRole('button', { name: 'Make a code' }).click();
  await expect(page.locator('[data-slot="toast"]').filter({ hasText: 'No pair_domain on this cluster.' })).toBeVisible();
});

test('onboarding: sign-in steps, Finish, then Open T3 signs this browser in (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const finished: unknown[] = [];
  await page.route(/\/api\/agents\/sara\/onboarding\/finish$/, (route) => {
    finished.push(route.request().method());
    return route.fulfill({ json: { ok: true, message: '(test) finished' } });
  });
  await page.route(/\/api\/agents\/sara\/pair$/, (route) =>
    route.fulfill({
      json: {
        ok: true,
        message: { available: true, kind: 'browser', url: 'https://agents.example.com/pair#token=t', expires: '', id: 'p' },
      },
    }),
  );
  await page.route('https://agents.example.com/**', (route) => route.fulfill({ body: 'T3', contentType: 'text/plain' }));
  await page.goto('/agents/sara/onboarding');
  await settled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Set up sara');
  await expect(group(page, '1 · Sign in to an AI · done')).toBeVisible();
  await expect(group(page, '2 · Connect your tools · done')).toBeVisible();
  await expect(group(page, '3 · GitHub · optional')).toBeVisible();
  await page.getByRole('button', { name: 'Finish setup' }).click();
  await expect.poll(() => finished).toEqual(['POST']);
  await page.route(/\/api\/agents\/sara\/accounts$/, async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as { onboarding: { done: boolean } };
    json.onboarding.done = true;
    await route.fulfill({ response, json });
  });
  await page.reload();
  await settled(page);
  await page.getByRole('button', { name: 'Open T3' }).click();
  await expect(page).toHaveURL('https://agents.example.com/pair#token=t');
});

test('the host agent: a card of its own above the people’s agents, never counted among them (intercepted) @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  const chat = await withHostAgent(page);
  await page.goto('/agents');
  await settled(page);
  const main = page.getByRole('main');
  const host = main.getByRole('region', { name: 'Host agent' });
  await expect(host).toContainText('Root on this machine · manages agentlab');
  await expect(host.locator('[data-mark="host"]')).toBeVisible();
  await expect(host.getByRole('link', { name: 'Chat' })).toHaveAttribute('href', chat);
  // the people's agents below it, counted without it
  await expect(main.getByText('3 of 3 agents online')).toBeVisible();
  const agents = main.getByRole('region', { name: 'Agents' });
  await expect(agents.getByRole('link', { name: /^sara/ })).toBeVisible();
  // each card with its companions joined under it, and the fleet's counts above
  await expect(agents.getByRole('list', { name: 'sara’s companions' }).getByRole('link', { name: /Helper/ })).toHaveAttribute(
    'href',
    '/companions/helper',
  );
  await expect(main.getByRole('list', { name: 'At a glance' })).toContainText('Agents online');
  await expect(main.getByRole('list', { name: 'Host' })).toHaveCount(0);
  if (shots) await page.screenshot({ path: shotName(info, '/agents_host'), fullPage: true });
  await host.getByRole('link', { name: /^Host agent/ }).click();
  await expect(page).toHaveURL(/\/agents\/host$/);
});

test('the host agent’s page: chat and pair, admins only, none of a container agent’s parts (intercepted) @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  const chat = await withHostAgent(page);
  await page.goto('/agents/host');
  await settled(page);
  const main = page.getByRole('main');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Host agent');
  await expect(main.getByText('Admins only · on this machine')).toBeVisible();
  await expect(main.locator('header [data-mark="host"]')).toBeVisible();
  const open = main.getByRole('navigation', { name: 'Open' });
  await expect(open.getByRole('link')).toHaveText(['Chat', 'Pair']);
  await expect(open.getByRole('link', { name: 'Chat' })).toHaveAttribute('href', chat);
  const settings = group(page, 'Settings');
  await expect(settings.getByRole('link')).toHaveText([
    /^Sign-ins/,
    /^Devices/,
    /^Usage-limit restarts/,
    /^Memory.*of this machine/,
    /^Jobs\s*Its chats’ restarts/,
  ]);
  await expect(settings).toContainText('[host_agent] in cluster.toml');
  for (const gone of [/^Terminal/, /^Files/, /^Browser/, /^Containers/, /^Config/, /Docket/, /companion/i])
    await expect(main.getByRole('link', { name: gone })).toHaveCount(0);
  await expect(main.getByRole('list', { name: 'Companions' })).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'Restart agent' })).toHaveCount(0);
  await expect(settings.getByRole('link', { name: /^Jobs/ })).toHaveAttribute('href', '/jobs?where=agent%3Ahost');
  if (shots) await page.screenshot({ path: shotName(info, '/agents/host'), fullPage: true });
  // Pair opens the naming sheet at once
  await open.getByRole('link', { name: 'Pair' }).click();
  await expect(page).toHaveURL(/\/agents\/host\?pair#devices$/);
  await expect(page.getByRole('dialog', { name: 'Pair the T3 app' })).toBeVisible();
});

test('restart agent asks first (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const asked: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/restart$/, (route) => {
    asked.push(1);
    return route.fulfill({ json: { ok: true, message: '(test) restarting' } });
  });
  await page.goto('/agents/admin');
  await settled(page);
  await page.getByRole('main').getByRole('button', { name: 'Restart agent' }).click();
  const confirm = page.getByRole('alertdialog', { name: /^Restart admin\?/ });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  expect(asked).toEqual([]);
});

test('a person sees only their own agents and companions @one-theme', async ({ browser, request }) => {
  const sara = { 'X-Agentlab-User': 'sara@example.com' };
  const nav = (await (await request.get('/api/nav', { headers: sara })).json()) as { agents: { name: string }[] };
  expect(nav.agents.map((a) => a.name)).toEqual(['sara', 'lab']);
  for (const path of [
    '/api/agents/admin',
    '/api/companions/scout',
    '/api/companions/scout/logs',
    '/api/services',
    '/api/secrets',
  ])
    expect((await request.get(path, { headers: sara })).status(), path).toBe(403);
  expect((await request.post('/api/agents/admin/pair', { headers: sara, data: { kind: 'browser' } })).status()).toBe(403);
  const context = await browser.newContext({ extraHTTPHeaders: sara });
  const page = await context.newPage();
  await page.goto('/agents');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByRole('link', { name: /^sara/ })).toBeVisible();
  await expect(main.getByRole('link', { name: /^lab/ })).toBeVisible();
  await expect(main.getByRole('link', { name: /^admin/ })).toHaveCount(0);
  // System keeps the hub's look and their notifications; the machine's pages are the admin's
  await page.goto('/system');
  await settled(page);
  for (const machine of [/^Services/, /^Secrets/, /^Manage agents/, /^Configs/])
    await expect(main.getByRole('link', { name: machine })).toHaveCount(0);
  await page.goto('/agents/sara');
  await settled(page);
  await expect(group(page, 'Companions').getByRole('link')).toHaveCount(1);
  await expect(group(page, 'Companions').getByRole('link', { name: /^Helper/ })).toContainText('Telegram');
  await context.close();
});

test('an admin sees how someone else’s agent and companion are, never their insides @one-theme', async ({ browser }) => {
  const context = await browser.newContext({ extraHTTPHeaders: { 'X-Agentlab-User': 'admin@example.com' } });
  const page = await context.newPage();
  const errors = await guard(page);
  await page.goto('/agents/sara');
  await settled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('sara');
  const main = page.getByRole('main');
  for (const insides of [/Sign-ins/, /Devices/, /Set up/, /^(Chat|Terminal|Files|Browser)$/])
    await expect(main.getByRole('link', { name: insides })).toHaveCount(0);
  await expect(main.getByRole('button', { name: /Pair/ })).toHaveCount(0);
  await page.goto('/companions/helper');
  await settled(page);
  await expect(main.getByText(/for its owner/)).toBeVisible();
  for (const insides of [/^Settings/, /^Diagnostics/, /^Tasks/, /^Cases/])
    await expect(main.getByRole('link', { name: insides })).toHaveCount(0);
  expect(errors).toEqual([]);
  await context.close();
});
