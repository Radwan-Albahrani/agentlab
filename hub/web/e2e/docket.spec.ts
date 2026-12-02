import { expect, test, type Page } from '@playwright/test';

// Docket over the fake agent's board (hub/tests/fake_docket.py): admin's agent has a card in every state, lab's is
// empty. Each test puts the seeded board back first, so the clicks really change it.

const BOARD = '/agents/admin/docket';

async function fresh(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const reset = await page.request.post('/api/agents/admin/docket/act', { data: { op: 'reset' } });
  expect(reset.ok()).toBe(true);
  return errors;
}

async function open(page: Page, view?: 'board' | 'list') {
  // the first time only: a reload keeps what the page chose since
  if (view)
    await page.addInitScript((v) => {
      if (!sessionStorage.getItem('docket.seeded')) {
        localStorage.setItem('docket.view', v);
        sessionStorage.setItem('docket.seeded', '1');
      }
    }, view);
  await page.goto(BOARD);
  await expect(page.getByRole('heading', { level: 1, name: 'Docket' })).toBeVisible();
}

const card = (page: Page, title: string) => page.getByRole('button', { name: title, exact: true });
const column = (page: Page, name: string) => page.getByRole('region', { name });
const sheet = (page: Page) => page.getByRole('dialog');

test('the board: five columns, the WIP limit, a drag between columns with Undo @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'board');
  for (const name of ['Backlog', 'Ready', 'Working', 'Review', 'Done']) await expect(column(page, name)).toBeVisible();
  await expect(column(page, 'Working').getByText('2/1')).toBeVisible(); // over its limit: warn
  await expect(column(page, 'Working').getByText('Planned and being built')).toBeVisible();
  const from = await card(page, 'Retry failed webhook deliveries with backoff').boundingBox();
  const to = await column(page, 'Backlog').boundingBox();
  if (!from || !to) throw new Error('board not drawn');
  await page.mouse.move(from.x + 20, from.y + 8);
  await page.mouse.down();
  for (const [x, y] of [
    [from.x + 30, from.y + 20],
    [to.x + to.width / 2, to.y + to.height - 40],
    [to.x + to.width / 2, to.y + to.height - 30],
  ] as const)
    await page.mouse.move(x, y, { steps: 8 });
  await page.mouse.up();
  await expect(
    column(page, 'Backlog').getByRole('button', { name: 'Retry failed webhook deliveries with backoff', exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Undo for \d s/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(
    column(page, 'Ready').getByRole('button', { name: 'Retry failed webhook deliveries with backoff', exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test('assign, decide a plan, and take back a merge OK @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'board');
  await page.getByRole('button', { name: 'Assign “Dark mode for the settings page” to the agent' }).click();
  await expect(
    page.getByRole('button', { name: /^Assigned to the agent: take “Dark mode for the settings page”/ }),
  ).toBeVisible();

  await card(page, 'Rate-limit sign-in attempts').click();
  const plan = sheet(page).getByRole('region', { name: 'Needs you' });
  await expect(plan.getByText('The plan waits for your OK')).toBeVisible();
  await expect(sheet(page).getByRole('region', { name: 'Plan' }).getByRole('listitem')).toHaveCount(3);
  await plan.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Approved: it starts the work.').first()).toBeVisible();
  await expect(sheet(page).getByRole('region', { name: 'Needs you' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);

  await card(page, 'Fix the flaky upload test').click();
  await sheet(page).getByRole('button', { name: 'Merge', exact: true }).click();
  await expect(page.getByText(/Merges in \d s/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).first().click();
  await expect(page.getByText('Undone: nothing was merged.').first()).toBeVisible();
  await expect(sheet(page).getByRole('button', { name: 'Merge', exact: true })).toBeVisible();
});

test('a link to a card opens the board with its sheet, and closing it keeps the board @one-theme', async ({ page }) => {
  await fresh(page);
  await page.goto(`${BOARD}/c7`);
  await expect(sheet(page).getByRole('textbox', { name: 'Title' })).toHaveValue('Rate-limit sign-in attempts');
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/agents\/admin\/docket$/);
});

test('quick add, filters and search, and the list with its groups @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'board');
  await column(page, 'Ready').getByRole('button', { name: 'Add a card to Ready' }).click();
  await page.getByRole('textbox', { name: 'New card in Ready' }).fill('Write the upgrade guide');
  await expect(page.getByRole('switch', { name: 'Also in Linear' })).toBeChecked(); // a team is set
  await page.getByRole('switch', { name: 'Assign to the agent' }).click();
  await page.keyboard.press('Enter');
  await expect(column(page, 'Ready').getByRole('button', { name: 'Write the upgrade guide', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Waits on' }).click();
  await page.getByRole('menuitemradio', { name: 'Needs you' }).click();
  await expect(card(page, 'Rate-limit sign-in attempts')).toBeVisible();
  await expect(card(page, 'Paginate the audit log')).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear' }).click();
  await page.getByRole('searchbox', { name: 'Search cards' }).fill('eng-119');
  await expect(card(page, 'Paginate the audit log')).toBeVisible();
  await expect(card(page, 'Rate-limit sign-in attempts')).toHaveCount(0);
  await page.getByRole('searchbox', { name: 'Search cards' }).fill('');

  await page.getByRole('radio', { name: 'List' }).click();
  await expect(page.getByRole('list', { name: 'Working' }).getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'By column' }).click();
  await page.getByRole('menuitemradio', { name: 'Group by status' }).click();
  await expect(page.getByRole('list', { name: 'Needs you' }).getByRole('listitem')).toHaveCount(3);
  await page.reload();
  await expect(page.getByRole('list', { name: 'Needs you' })).toBeVisible(); // the view and grouping are kept
});

test('keyboard: j and k move, a assigns, m moves, Enter opens @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'board');
  await page.keyboard.press('j');
  await expect(card(page, 'Dark mode for the settings page')).toBeFocused();
  await page.keyboard.press('j');
  await expect(card(page, 'Try a smaller base image for the agent')).toBeFocused();
  await page.keyboard.press('k');
  await expect(card(page, 'Dark mode for the settings page')).toBeFocused();
  await page.keyboard.press('a');
  await expect(page.getByRole('button', { name: /^Assigned to the agent: take “Dark mode/ })).toBeVisible();
  await card(page, 'Dark mode for the settings page').focus();
  await page.keyboard.press('m');
  await page.getByRole('dialog', { name: 'Move to…' }).getByRole('button', { name: 'Done' }).click();
  await expect(column(page, 'Done').getByRole('button', { name: 'Dark mode for the settings page', exact: true })).toBeVisible();
  await card(page, 'Dark mode for the settings page').focus();
  await page.keyboard.press('Enter');
  await expect(sheet(page).getByRole('textbox', { name: 'Title' })).toHaveValue('Dark mode for the settings page');
});

for (const width of [390, 320])
  test(`a phone at ${width}: the list first, the board one column at a time, Move to… in the sheet @phone`, async ({ page }) => {
    const errors = await fresh(page);
    await page.setViewportSize({ width, height: 800 });
    await open(page);
    await expect(page.getByRole('list', { name: 'Ready' })).toBeVisible(); // the list is a phone's first view
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await page.getByRole('radio', { name: 'Board' }).click();
    await expect(page.getByRole('button', { name: /^Working · 2\/1/ })).toBeVisible();
    await page.getByRole('button', { name: 'Next column' }).click();
    await expect(page.getByRole('button', { name: /^Review · 3/ })).toBeVisible();
    await card(page, 'Cache the pricing table').click();
    // opened from the keyboard: a click on the sheet while it still rises scrolls it, which it takes as a swipe away
    const moveTo = sheet(page).getByRole('button', { name: 'Move to…' });
    await expect(moveTo).toBeInViewport();
    await moveTo.evaluate((el) => {
      el.focus({ preventScroll: true });
    });
    await page.keyboard.press('Enter');
    await page.getByRole('menuitemradio', { name: 'Done' }).click();
    await expect(page.getByText('Moved to Done.').first()).toBeVisible();
    await expect(async () => {
      await page.keyboard.press('Escape'); // the menu first, if it kept focus, then the sheet
      await expect(sheet(page)).toHaveCount(0, { timeout: 1000 });
    }).toPass();
    await expect(page.getByRole('button', { name: /^Review · 2/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });

test('an empty Docket says what it is and how to start; an admin sees counts only of someone else’s @one-theme', async ({
  browser,
}) => {
  const sara = await browser.newContext({ extraHTTPHeaders: { 'X-Agentlab-User': 'sara@example.com' } });
  const page = await sara.newPage();
  await page.goto('/agents/lab/docket');
  await expect(page.getByRole('heading', { name: 'Work for lab, one card at a time' })).toBeVisible();
  await expect(page.getByText('Linear is optional', { exact: false })).toBeVisible();
  await sara.close();
  const admin = await browser.newContext({ extraHTTPHeaders: { 'X-Agentlab-User': 'admin@example.com' } });
  const other = await admin.newPage();
  await other.goto('/agents/sara/docket');
  await expect(other.getByText("sara's Docket is for its owner")).toBeVisible();
  await expect(other.getByText(/0 ready · 0 working/)).toBeVisible();
  await expect(
    other.getByRole('navigation', { name: 'sara and its companions' }).getByRole('link', { name: 'Docket' }),
  ).toHaveCount(0);
  await admin.close();
});
