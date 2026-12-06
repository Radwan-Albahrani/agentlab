import { expect, test, type Page } from '@playwright/test';
import { group, guard, isPhone, menuItem, opened, settled, shotName, shots, toast, withHostAgent } from './support';

// the hub's Docket answers 50 ports above it (hub/test.sh)
function docketOf(base: string): string {
  const url = new URL(base);
  url.port = String(Number(url.port) + 50);
  return url.origin;
}

// a handler passing a request through to the hub may still run as the test ends: let it finish before the page goes;
// then Docket goes back to its seed, as a test that approves a plan changes it
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
  const reset = await page.request.post(`${docketOf(test.info().project.use.baseURL ?? '')}/test/reset`, { data: {} });
  expect(reset.ok()).toBe(true);
});

// Agents: the list with the open agent beside it, an agent's page and its parts (devices, sign-ins), setting one up,
// and who sees what.

const list = (page: Page, name: string) => group(page, name);
const panel = (page: Page, name: string) => page.getByRole('main').getByRole('region', { name, exact: true });

test('the agents list: yours with what each does, the one that needs you open beside it @one-theme', async ({ page }, info) => {
  await guard(page);
  await page.goto('/agents');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByText(/^\d+ needs? you/)).toBeVisible();
  const admin = list(page, 'Yours').getByRole('link', { name: /^admin\s*Needs you/ });
  await expect(admin).toHaveAttribute('aria-current', 'true');
  await expect(admin).toContainText('Start: Fix the flaky upload test');
  await expect(list(page, 'Yours').getByRole('link', { name: /^sara\s*Working/ })).toContainText('1 chat running');
  // the open agent: what waits on you, what runs now, its companions, the last six hours
  const open = panel(page, 'admin');
  await expect(open.getByRole('link', { name: 'Open chat' })).toHaveAttribute('href', /_agentlab\/view\/admin/);
  const waiting = group(page, 'Waiting on you');
  await expect(waiting).toContainText('Retry failed webhook deliveries with backoff');
  await expect(waiting.getByRole('button', { name: 'Approve' })).toBeVisible();
  await expect(waiting.getByRole('link', { name: 'Review' }).first()).toHaveAttribute('href', '/docket/ENG-5');
  await expect(waiting.getByRole('link', { name: 'Answer' })).toBeVisible();
  const now = group(page, 'Now');
  await expect(now.getByRole('img', { name: 'Step 4 of 5' })).toBeVisible();
  await expect(now).toContainText('Migrate billing to the new API');
  await expect(group(page, 'Companions')).toContainText('Scout');
  await expect(group(page, 'Last 6 hours')).toBeVisible();
  if (shots) await page.screenshot({ path: shotName(info, '/agents_split'), fullPage: true });
  // another of yours opens beside the list
  await list(page, 'Yours').getByRole('link', { name: /^sara/ }).click();
  await expect(page).toHaveURL(/\/agents\?open=sara$/);
  await expect(panel(page, 'sara')).toBeVisible();
});

test('someone else’s agents: up or down only, nothing to open, and the API refuses their panel @one-theme', async ({
  browser,
  request,
}) => {
  const headers = { 'X-Agentlab-User': 'admin@example.com' };
  expect((await request.get('/api/agents/sara/now', { headers })).status()).toBe(403);
  const context = await browser.newContext({ extraHTTPHeaders: headers });
  const page = await context.newPage();
  const errors = await guard(page);
  await page.goto('/agents');
  await settled(page);
  await expect(list(page, 'Yours').getByRole('link', { name: /^admin/ })).toBeVisible();
  const others = list(page, 'Others');
  await expect(others.getByText('Status only')).toHaveCount(2);
  await expect(others.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('main').getByText('You see whether they’re up, never their chats.')).toBeVisible();
  // asking for one of theirs opens yours instead
  await page.goto('/agents?open=sara');
  await settled(page);
  await expect(panel(page, 'admin')).toBeVisible();
  await expect(panel(page, 'sara')).toHaveCount(0);
  expect(errors).toEqual([]);
  await context.close();
});

test('a plan is approved from the open agent, and its ask leaves @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/agents?open=admin');
  await settled(page);
  const waiting = group(page, 'Waiting on you');
  await expect(waiting).toContainText('Retry failed webhook deliveries with backoff');
  await waiting.getByRole('button', { name: 'Approve' }).click();
  await expect(waiting).not.toContainText('Retry failed webhook deliveries with backoff');
});

test('a phone lists the agents, and a tap opens the agent’s page @phone', async ({ page }) => {
  await guard(page);
  await page.goto('/agents');
  await settled(page);
  await expect(page.getByRole('main').getByRole('region', { name: 'admin' })).toHaveCount(0);
  await list(page, 'Yours')
    .getByRole('link', { name: /^admin/ })
    .click();
  await expect(page).toHaveURL(/\/agents\/admin$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('admin');
});

test('no agents: says what an agent is and offers to add one (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  await page.route(/\/api\/agents$/, (route) => route.fulfill({ json: { agents: [] } }));
  await page.goto('/agents');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByText('No agents yet')).toBeVisible();
  await expect(main.getByRole('link', { name: 'Add an agent' })).toHaveAttribute('href', '/manage');
});

test('a down agent of yours: the list says when it last answered, its panel why it is down (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const since = Math.trunc(Date.now() / 1000) - 840;
  await page.route(/\/api\/agents$/, async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as { agents: { name: string }[] };
    json.agents = json.agents.map((a) =>
      a.name === 'admin' ? { name: 'admin', online: false, state: 'not answering', mine: true, since } : a,
    );
    await route.fulfill({ response, json });
  });
  await page.goto('/agents?open=admin');
  await settled(page);
  await expect(list(page, 'Yours').getByRole('link', { name: /^admin/ })).toContainText('Last answered 14 min ago');
  const open = panel(page, 'admin');
  await expect(open).toContainText('Its container runs, but it doesn’t answer');
  await expect(open.getByRole('link', { name: 'Open', exact: true })).toHaveAttribute('href', '/agents/admin');
});

test('a paused agent opens its paused chats, each saying who continues it (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const at = Math.trunc(Date.now() / 1000);
  const idle = { running: 0, background: 0, waiting: 0, done: 0, failed: 0, recovered: 0 };
  const limited = { ...idle, limited: 2, resumesAt: at + 3600 };
  await page.route(/\/api\/now$/, (route) =>
    route.fulfill({ json: { agents: [{ ...limited, name: 'admin', chat: '', docket: null }], at } }),
  );
  await page.route(/\/api\/agents\/admin\/now$/, (route) =>
    route.fulfill({
      json: { live: limited, docket: null, working: [], asking: [], waiting: [], companions: [], upSince: null },
    }),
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
  await page.goto('/agents?open=admin');
  await settled(page);
  const row = group(page, 'Now').getByText('2 chats paused for the usage limit');
  await expect(row).toBeVisible();
  const see = group(page, 'Now').getByRole('link', { name: 'See chats' });
  await expect(see).toHaveAttribute('href', '/agents/admin#restarts');
  await see.click();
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
        message: {
          available: true,
          kind: 'browser',
          url: 'https://agents.example.com/pair#token=t',
          expires: '',
          id: 'p',
        },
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

test('the host agent: under This machine, apart from the people’s agents, opening beside the list (intercepted) @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  const chat = await withHostAgent(page);
  await page.goto('/agents');
  await settled(page);
  const row = list(page, 'This machine').getByRole('link', { name: /^Host agent/ });
  await expect(row).toContainText('Root on this machine');
  await expect(row.locator('[data-mark="host"]')).toBeVisible();
  await expect(list(page, 'Yours').getByRole('link', { name: /^Host agent/ })).toHaveCount(0);
  await row.click();
  await expect(page).toHaveURL(/\/agents\?open=host$/);
  const open = panel(page, 'Host agent');
  await expect(open.getByRole('link', { name: 'Open chat' })).toHaveAttribute('href', chat);
  // none of a container agent's parts
  await expect(open.getByRole('link', { name: 'Terminal' })).toHaveCount(0);
  await expect(group(page, 'Companions')).toHaveCount(0);
  if (shots) await page.screenshot({ path: shotName(info, '/agents_host'), fullPage: true });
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
    '/api/agents/admin/now',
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

// PR watches: an agent's owner sees each watch as a card read from its machines, acts on it, and starts one.

// A watch's card, found by its PR's number and title (every card's caption is its repository).
const card = (page: Page, n: number) =>
  page
    .getByRole('main')
    .getByRole('list')
    .filter({ has: page.getByText(new RegExp(`^#${n} `)) })
    .first();

test('PR watches: a card per PR on its way to production, its claims, what broke and its fix', async ({ page }, info) => {
  const errors = await guard(page);
  await page.goto('/agents/admin');
  await settled(page);
  const row = page.getByRole('main').getByRole('link', { name: /^PR watches/ });
  await expect(row).toContainText('13 running · 6 need you');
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
  // each claim before → after; something new against before the release
  await expect(card(page, 400)).toContainText('Speeds up the board query');
  await expect(card(page, 400)).toContainText('420 ms before · 315 ms so far');
  await expect(card(page, 400)).toContainText('No new issues so far · until');
  await expect(card(page, 409)).toContainText('Failing · DrizzleQueryError on gift_cards.balance (12×)');
  await expect(card(page, 412)).toContainText('New since release · 41 in 15 min · none before release');
  await expect(card(page, 412).getByRole('list', { name: /on its way/ })).toContainText('New issues');
  await expect(card(page, 400)).toContainText('whole service · may not be this PR');
  await expect(card(page, 405).getByRole('link', { name: /^Sign in…/ })).toHaveAttribute('href', '/agents/admin/accounts');
  // a confirm only for a call that isn't marked read-only: the tool and its exact arguments, allowed once
  await expect(card(page, 403)).toContainText(
    '#403’s watch wants to call logs/run_query. It isn’t marked read-only, so it could change data. Allow it?',
  );
  await expect(card(page, 403).locator('code')).toContainText("checkouts | where coupon_code != '' | count");
  await expect(card(page, 403).getByRole('button', { name: /^Allow this call/ })).toBeVisible();
  await expect(card(page, 403)).toContainText('An email’s words can’t be checked from production logs');
  await expect(card(page, 402)).toContainText('I can’t see production for acme/shop');
  const finished = group(page, 'Finished');
  await expect(finished).toContainText('Verified · acme/shop · No new issues in 4 h after release');
  await expect(finished).toContainText('Partly verified');
  await expect(finished).toContainText('Didn’t work · acme/shop · 1 new error since release, none before');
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
    .getByRole('button', { name: /^Allow this call/ })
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
  await page.route(/\/api\/agents\/admin\/watches$/, (route) => route.fulfill({ json: { watches: [], connectors: [] } }));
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
