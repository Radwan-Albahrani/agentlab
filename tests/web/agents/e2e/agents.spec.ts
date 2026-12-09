import { expect, test, type Page } from '@playwright/test';
import {
  fakeKeyboard,
  group,
  guard,
  isPhone,
  keyboard,
  menuItem,
  opened,
  settled,
  shotName,
  shots,
  still,
  toast,
  withHostAgent,
} from '../../support/e2e';

// a handler passing a request through to the hub may still run as the test ends: let it finish before the page goes
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));

const bottom = (box: { y: number; height: number } | null) => (box ? box.y + box.height : Infinity);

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

test('a paused agent’s card opens its paused chats, each saying who continues it (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const at = Math.trunc(Date.now() / 1000);
  const idle = { chat: '', chats: [], running: 0, background: 0, waiting: 0, done: 0, failed: 0, recovered: 0 };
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
  await expect(paused.getByRole('button', { name: 'Open' })).toBeVisible(); // in the app, or on the web signed in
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
  // the chat through the hub's redirect, which signs this browser in to T3 on the way (in a new tab)
  await page
    .context()
    .route(/\/api\/agents\/admin\/t3$/, (route) => route.fulfill({ body: 'T3', contentType: 'text/plain' }));
  const tab = page.waitForEvent('popup');
  await open.getByRole('button', { name: 'Chat' }).click();
  await expect(await tab).toHaveURL(/\/api\/agents\/admin\/t3$/);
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

// the sheet's pages, as the hub answers them (the throwaway hub has no relay address of its own)
const RELAY = 'https://relay.example.com';
// the PowerShell command's arguments, a line each (a backtick continues the command), as the sheet's text reads
const POWERSHELL_ARGS = `-Hub ${RELAY} \` -Agent admin \` -Code ABCD-2345`;
const NO_RELAY = { relay: '', pairing: null, computer: null };
const WAITING = { relay: RELAY, pairing: { code: 'ABCD-2345', expires: Date.now() / 1000 + 900 }, computer: null };
const EXPIRED = { ...WAITING, pairing: { code: 'ABCD-2345', expires: Date.now() / 1000 - 30 } };
const COMPUTER = {
  name: 'laptop',
  address: `${RELAY}/local/0123456789abcdef/mcp`,
  token: 'ab'.repeat(32),
  online: true,
  seen: Date.now() / 1000 - 4,
  why: '',
};
const CONNECTED = { relay: RELAY, pairing: null, computer: COMPUTER };
const OFFLINE = { ...CONNECTED, computer: { ...COMPUTER, online: false, seen: Date.now() / 1000 - 7200 } };
const UNREACHABLE = {
  ...CONNECTED,
  computer: { ...COMPUTER, why: 'nothing answers at the tunnel: connection refused' },
};

async function sheetAnswers(page: Page, answer: () => unknown) {
  await page.route(/\/api\/agents\/admin\/computer$/, (route) => route.fulfill({ json: answer() }));
}

test('connect your computer: the command, then connected with the connector, offline, unreachable and not set up (intercepted) @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  let answer: unknown = WAITING;
  await sheetAnswers(page, () => answer);
  const token = { added: true, custom: true, token: true };
  await page.route(/\/api\/agents\/admin\/accounts$/, async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { connectors: unknown[] };
    body.connectors.push(
      { ...token, key: 'laptop', name: 'laptop', what: 'laptop.example.com', ready: true, offline: false },
      { ...token, key: 'desk', name: 'desk', what: '192.168.1.20:8000', ready: false, offline: true },
    );
    await route.fulfill({ response: res, json: body });
  });
  const posted: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/accounts\/act$/, (route) => {
    posted.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: '' } });
  });
  await page.goto('/agents/admin/accounts');
  await settled(page);
  const connectors = group(page, /^Connectors/);
  await expect(connectors.getByRole('listitem').filter({ hasText: 'laptop' })).toContainText('Ready');
  await expect(connectors.getByRole('listitem').filter({ hasText: 'desk' })).toContainText('Offline');
  await connectors.getByRole('button', { name: /^Connect your computer/ }).click();
  const sheet = await opened(page.getByRole('dialog', { name: 'Connect your computer' }));
  const shoot = async (state: string) => {
    if (!shots) return;
    await page.setViewportSize({ width: 1440, height: 1000 });
    await still(sheet);
    await page.screenshot({ path: shotName(info, `/agents/admin/accounts#connect-computer-${state}-1440`) });
  };
  // waiting: one command with everything in it, for each system
  await sheet.getByRole('radio', { name: 'Linux' }).click();
  await expect(sheet).toContainText(`install.sh | sh -s -- --hub ${RELAY} --agent admin --code ABCD-2345`);
  await expect(sheet).toContainText('Waiting for your computer…');
  await shoot('waiting');
  await sheet.getByRole('radio', { name: 'Windows' }).click();
  await expect(sheet).toContainText(POWERSHELL_ARGS);
  await shoot('waiting-windows');
  // the computer runs it: the sheet flips on its own
  answer = CONNECTED;
  await expect(sheet).toContainText('Connected', { timeout: 15_000 });
  await expect(sheet).toContainText(COMPUTER.address);
  await expect(sheet).toContainText(COMPUTER.token);
  await shoot('connected');
  await sheet.getByRole('button', { name: /^Add to admin/ }).click();
  await expect
    .poll(() => posted)
    .toContainEqual({ action: 'mcp-custom', name: 'laptop', url: COMPUTER.address, token: COMPUTER.token });
  // a connected sheet looks again every 10 s or more: each of the next states loads the page afresh
  const show = async (next: unknown, text: string, state: string) => {
    answer = next;
    await page.reload();
    await settled(page);
    await connectors.getByRole('button', { name: /^Connect your computer/ }).click();
    await expect(await opened(page.getByRole('dialog', { name: 'Connect your computer' }))).toContainText(text);
    await shoot(state);
  };
  await show(OFFLINE, 'It reconnects by itself', 'offline');
  await show(UNREACHABLE, 'nothing answers at the tunnel', 'unreachable');
  await show(EXPIRED, 'That code expired', 'expired');
  await show(NO_RELAY, 'Not set up on this hub yet', 'empty');
});

// one page at both phone widths: resized, not loaded again
test('connect your computer on a phone at 390 and 320: every state fits, nothing sideways @phone', async ({
  page,
}, info) => {
  test.skip(!isPhone(info));
  const errors = await guard(page);
  let answer: unknown = WAITING;
  await sheetAnswers(page, () => answer);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto('/agents/admin/accounts');
  await settled(page);
  await group(page, /^Connectors/)
    .getByRole('button', { name: /^Connect your computer/ })
    .tap();
  let sheet = await opened(page.getByRole('dialog', { name: 'Connect your computer' }));
  await sheet.getByRole('radio', { name: 'macOS' }).tap();
  // the whole command shows, wrapped: nothing of it is out of sight sideways
  const command = sheet.locator('pre[aria-label="Run this in a terminal"]');
  await expect(command).toContainText(`install.sh | sh -s -- --hub ${RELAY} --agent admin --code ABCD-2345`);
  const fits = async (width: number, state: string) => {
    await page.setViewportSize({ width, height: 700 });
    for (const pre of await sheet.locator('pre').all()) {
      expect(await pre.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (shots) {
      await still(sheet);
      await page.screenshot({ path: shotName(info, `/agents/admin/accounts#connect-computer-${state}-${width}`) });
    }
  };
  for (const width of [390, 320]) await fits(width, 'waiting');
  // the PowerShell command wraps too, whole
  await sheet.getByRole('radio', { name: 'Windows' }).tap();
  await expect(sheet.locator('pre[aria-label="Run this in PowerShell"]')).toContainText(POWERSHELL_ARGS);
  for (const width of [390, 320]) await fits(width, 'waiting-windows');
  for (const [state, next, text] of [
    ['connected', CONNECTED, COMPUTER.token],
    ['offline', OFFLINE, 'It reconnects by itself'],
    ['unreachable', UNREACHABLE, 'nothing answers at the tunnel'],
    ['expired', EXPIRED, 'That code expired'],
    ['empty', NO_RELAY, 'Not set up on this hub yet'],
  ] as const) {
    // a connected sheet looks again every 10 s or more: each state loads the page afresh
    answer = next;
    await page.reload();
    await settled(page);
    await group(page, /^Connectors/)
      .getByRole('button', { name: /^Connect your computer/ })
      .tap();
    sheet = await opened(page.getByRole('dialog', { name: 'Connect your computer' }));
    await expect(sheet).toContainText(text);
    for (const width of [390, 320]) await fits(width, state);
  }
  expect(errors).toEqual([]);
});

// the add form's fields ride the keyboard (the computer sheet has no field to type in)
test('the MCP server form on a phone at 320 and 390 rides the keyboard: its fields and Add stay in sight @phone @keyboard', async ({
  page,
}, info) => {
  test.skip(!isPhone(info));
  const errors = await guard(page);
  await fakeKeyboard(page);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/agents/admin/accounts');
  await settled(page);
  await group(page, /^Connectors/)
    .getByRole('button', { name: /^Add any MCP server/ })
    .tap();
  // visible, not opened(): WebKit keeps a sheet open from the first render in its starting style for seconds after it
  // is in place, and the sheet's own position is what the checks below wait on
  const form = page.getByRole('dialog', { name: 'MCP server', exact: true });
  await expect(form).toBeVisible();
  await form.getByRole('textbox', { name: 'Address' }).focus();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 700 });
    await keyboard(page, 300);
    // the whole sheet, its fields and its Add sit above the keyboard
    await expect.poll(async () => bottom(await form.boundingBox())).toBeLessThanOrEqual(700 - 300);
    for (const part of [
      form.getByRole('button', { name: 'Add' }),
      form.getByRole('textbox', { name: 'Name' }),
      form.getByRole('textbox', { name: 'Address' }),
      form.getByLabel('Token'),
    ]) {
      const box = await part.boundingBox();
      expect(box?.y).toBeGreaterThanOrEqual(0);
      expect(bottom(box)).toBeLessThanOrEqual(700 - 300);
    }
    if (shots) {
      await still(form);
      await page.screenshot({ path: shotName(info, `/agents/admin/accounts#connect-computer-form-${width}`) });
    }
  }
  expect(errors).toEqual([]);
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
  await expect(
    page.locator('[data-slot="toast"]').filter({ hasText: 'No pair_domain on this cluster.' }),
  ).toBeVisible();
});

test('onboarding: sign-in steps, Finish, then Open T3 signs this browser in (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const finished: unknown[] = [];
  await page.route(/\/api\/agents\/sara\/onboarding\/finish$/, (route) => {
    finished.push(route.request().method());
    return route.fulfill({ json: { ok: true, message: '(test) finished' } });
  });
  // the hub's redirect, which pairs this browser on the way (its own tests: tests/hub/pairing/unit/t3open.test.ts)
  await page.route(/\/api\/agents\/sara\/t3$/, (route) => route.fulfill({ body: 'T3', contentType: 'text/plain' }));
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
  await expect(page).toHaveURL(/\/api\/agents\/sara\/t3$/);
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
  await page.context().route(chat, (route) => route.fulfill({ body: 'T3', contentType: 'text/plain' }));
  const tab = page.waitForEvent('popup');
  await host.getByRole('button', { name: 'Chat' }).click();
  await expect(await tab).toHaveURL(chat);
  // the people's agents below it, counted without it
  await expect(main.getByText('3 of 3 agents online')).toBeVisible();
  await expect(group(page, 'Yours').getByRole('link', { name: /^admin/ })).toBeVisible();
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
  await expect(open.getByRole('button')).toHaveText(['Chat']);
  await expect(open.getByRole('link')).toHaveText(['Pair']);
  await page.context().route(chat, (route) => route.fulfill({ body: 'T3', contentType: 'text/plain' }));
  const tab = page.waitForEvent('popup');
  await open.getByRole('button', { name: 'Chat' }).click();
  await expect(await tab).toHaveURL(chat);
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
  expect((await request.post('/api/agents/admin/pair', { headers: sara, data: { kind: 'browser' } })).status()).toBe(
    403,
  );
  const context = await browser.newContext({ extraHTTPHeaders: sara });
  const page = await context.newPage();
  await page.goto('/agents');
  await settled(page);
  const main = page.getByRole('main');
  // only their own agents: still under Yours
  await expect(group(page, 'Yours').getByRole('link', { name: /^sara/ })).toBeVisible();
  await expect(group(page, 'Yours').getByRole('link', { name: /^lab/ })).toBeVisible();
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

test('an admin sees how someone else’s agent and companion are, never their insides @one-theme', async ({
  browser,
}) => {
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

// PR watches: an agent's owner sees each watch as a card read from its machines, acts on it, and starts one.

// A watch's card, found by its PR's number and title (every card's caption is its repository).
const card = (page: Page, n: number) =>
  page
    .getByRole('main')
    .getByRole('list')
    .filter({ has: page.getByText(new RegExp(`^#${n} `)) })
    .first();

test('PR watches: a card per PR on its way to production, its claims, what broke and its fix', async ({
  page,
}, info) => {
  const errors = await guard(page);
  await page.goto('/agents/admin');
  await settled(page);
  const row = page.getByRole('main').getByRole('link', { name: /^PR watches/ });
  await expect(row).toContainText(/13 running: #412 .+ \+12 · 6 need you/);
  await row.click();
  await expect(page).toHaveURL(/\/agents\/admin#watches$/);
  await settled(page);
  // its way to production: each stage reached, the one it's at, and before the merge its review and checks
  const track = card(page, 400).getByRole('list', { name: '#400 on its way to production' });
  await expect(track.getByRole('listitem')).toHaveText([
    /^Open, done/,
    /^Merged, done/,
    /^In production, done/,
    /^Checking \(4\sh\), now, until /,
    /^Verdict, not yet/,
  ]);
  await expect(card(page, 396)).toContainText('changes asked · checks failing');
  // each claim with its last check's verdict and why, and how it's checked; something new since the release
  await expect(card(page, 400)).toContainText('Speeds up the board query');
  await expect(card(page, 400)).toContainText('Working · p95 is 315 ms since release, against 420 ms the day before');
  await expect(card(page, 400)).toContainText('Checked in logs: p95 of board_query_ms per hour');
  await expect(card(page, 400)).toContainText('Couldn’t tell · the logs don’t say whether a load was cached');
  await expect(card(page, 400)).toContainText('No new issues so far · until');
  await expect(card(page, 409)).toContainText('Failing · Every balance check fails with DrizzleQueryError');
  await expect(card(page, 412)).toContainText('New since release · PaymentDeclined rose from about 2 an hour');
  await expect(card(page, 412).getByRole('list', { name: /on its way/ })).toContainText('New issues');
  // the model each step ran on: the PR's reading, triage and the fix, and the quick model the checks run on
  await expect(
    page
      .getByRole('main')
      .getByText(/PR read by Sonnet\s4\.5/)
      .first(),
  ).toBeVisible(); // a card's footer
  await expect(card(page, 412)).toContainText('looked into on Opus 4.5');
  await expect(card(page, 409)).toContainText('on Opus 4.5');
  await expect(card(page, 400)).toContainText(/5 checks · last \d+ min ago · next/);
  await expect(card(page, 400)).toContainText('Reads errors, logs, read tools only · on Haiku 4.5');
  await expect(card(page, 400)).toContainText('Also watching for New checkout errors');
  await expect(card(page, 401)).toContainText('3 missed');
  await expect(card(page, 401)).toContainText('it asked for a tool it may not use: Bash');
  await expect(card(page, 405).getByRole('link', { name: /^Sign in…/ })).toHaveAttribute(
    'href',
    '/agents/admin/accounts',
  );
  // a confirm shows the plan: what its checks read and a release call that isn't marked read-only, with its arguments
  await expect(card(page, 403)).toContainText(
    '#403’s watch asks first. Its checks will read errors, logs, metrics with only the read tools named below, on a quick model, every 15 minutes at first. To see the release it calls deploys/run_query, which isn’t marked read-only, so it could change data. Allow?',
  );
  // and each connector's read tools by name, which the Allow covers
  await expect(card(page, 403)).toContainText('Reads logs');
  await expect(card(page, 403)).toContainText('count_events, describe_dataset, get_dataset_fields');
  await expect(card(page, 403)).toContainText('No read tools');
  await expect(card(page, 403).locator('code')).toContainText("deploys | where env == 'production' | top 5");
  await expect(card(page, 403).getByRole('button', { name: /^Allow/ })).toBeVisible();
  await expect(card(page, 403)).toContainText('An email’s words can’t be checked from production logs');
  await expect(card(page, 402)).toContainText('I can’t see production for acme/shop');
  const finished = group(page, 'Finished');
  await expect(finished).toContainText('Verified · acme/shop · No new issues in 4 h after release');
  await expect(finished).toContainText('Partly verified');
  await expect(finished).toContainText('Didn’t work · acme/shop · 1 new issue since release');
  if (shots) await page.screenshot({ path: shotName(info, '/agents/admin#watches'), fullPage: true });
  // what each press sends names what the page showed (the reviewed commit, the calls' hash), which the hub signs
  const acted: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/watches\/act$/, async (route) => {
    acted.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  // the fix waits on the owner: a merge goes to the agent at once, with 6 s to take it back
  await card(page, 409)
    .getByRole('button', { name: /^Merge the fix/ })
    .click();
  const undo = toast(page, 'Merging #415');
  await expect(undo).toBeVisible();
  await undo.getByRole('button', { name: 'Undo' }).click();
  await expect(toast(page, '(test) not sent')).toBeVisible();
  await card(page, 403)
    .getByRole('button', { name: /^Allow/ })
    .click();
  await expect.poll(() => acted.length).toBe(3);
  expect(acted).toEqual([
    expect.objectContaining({ action: 'merge', seen: 'c415' }),
    expect.objectContaining({ action: 'undo', seen: 'c415' }),
    expect.objectContaining({ action: 'confirm', seen: 'a403' }),
  ]);
  expect(errors).toEqual([]);
});

test('PR watches: none yet says what a watch is and how to start one @one-theme', async ({ page }, info) => {
  const errors = await guard(page);
  await page.route(/\/api\/agents\/admin\/watches$/, (route) =>
    route.fulfill({ json: { watches: [], connectors: [], waiting: 0 } }),
  );
  await page.goto('/agents/admin#watches');
  await settled(page);
  await expect(page.getByRole('main').getByText('No PR watches yet')).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: 'Watch a PR…' })).toBeVisible();
  if (shots) await page.screenshot({ path: shotName(info, '/agents/admin#watches-empty'), fullPage: true });
  expect(errors).toEqual([]);
});

for (const width of [390, 320])
  test(`PR watches on a phone at ${width}: the cards fit, the sheets ride the keyboard @phone @keyboard`, async ({
    page,
  }, info) => {
    test.skip(!isPhone(info));
    const errors = await guard(page);
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/agents/admin#watches');
    await settled(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (shots) await page.screenshot({ path: shotName(info, `/agents/admin#watches-${width}`), fullPage: true });
    await page.getByRole('main').getByRole('button', { name: 'Watch a PR…' }).tap();
    const start = await opened(page.getByRole('dialog', { name: 'Watch a PR' }));
    await start.getByRole('textbox', { name: 'Pull request' }).fill('https://github.com/acme/shop/pull/420');
    // the sheet holds the focus over the tab bar (the shell moves the bar aside once a real keyboard is up)
    await expect(start.getByRole('textbox', { name: 'Pull request' })).toBeFocused();
    await expect(page.getByRole('navigation', { name: 'Places' })).toHaveAttribute('inert', '');
    if (shots) await page.screenshot({ path: shotName(info, `/agents/admin#watches-start-${width}`) });
    await start.getByRole('button', { name: 'Watch', exact: true }).tap();
    await expect(start).toBeHidden();
    await card(page, 402)
      .getByRole('button', { name: /^Tell me how…/ })
      .tap();
    const answer = await opened(page.getByRole('dialog', { name: 'How do you check it?' }));
    await answer.getByRole('textbox', { name: 'How you check production' }).fill('The API errors board');
    if (shots) await page.screenshot({ path: shotName(info, `/agents/admin#watches-answer-${width}`) });
    expect(errors).toEqual([]);
  });

test('a pull request is watched after release from its menu @one-theme', async ({ page }) => {
  const errors = await guard(page);
  const asked: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/watches\/start$/, async (route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, message: 'Watching example/app#13 to production, then 4 h of checks.' } });
  });
  await page.goto('/companions/scout/pulls');
  await settled(page);
  await page.getByRole('main').getByRole('button', { name: '#13: actions' }).click();
  await menuItem(page, 'Watch to production').click();
  await expect(toast(page, 'Watching example/app#13')).toBeVisible();
  expect(asked).toEqual([{ pr: expect.stringContaining('/pull/13') }]);
  expect(errors).toEqual([]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
