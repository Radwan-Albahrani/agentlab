import { expect, test, type Browser, type Page } from '@playwright/test';
import { isPhone, toast } from './support';

// Docket over each hub's own real Docket service (apps/docket/test/instance.ts), seeded with: Engineering (ENG), the
// admin's team board with sara a member and agent admin working two issues (a plan and a merge wait on the admin, a
// call to it failed); Design (DES), sara's, where the admin is a viewer; and sara's private board. Each test puts the
// seed back first, so the clicks really change it. The page is the admin's; a context with sara's header is sara's.

const SARA = 'sara@example.com';

// Headless WebKit has no GPU here: it draws backdrop filters in software at about a frame a second, and every click
// waits on frames. iOS draws them on its GPU, and the WebKit tests check what the keyboard moves, not the frosting.
test.beforeEach(async ({ page, browserName }) => {
  if (browserName !== 'webkit') return;
  await page.addInitScript(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('*, ::before, ::after { -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
});

// the hub's Docket answers 50 ports above it (hub/test.sh)
function docketOf(base: string): string {
  const url = new URL(base);
  url.port = String(Number(url.port) + 50);
  return url.origin;
}

async function fresh(page: Page, empty = false, mine = false) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const base = test.info().project.use.baseURL ?? '';
  const reset = await page.request.post(`${docketOf(base)}/test/reset`, { data: { empty } });
  expect(reset.ok()).toBe(true);
  if (!mine) await allIssues(page);
  return errors;
}

// A board opens on the person's own issues (Assigned to me); these tests start from All, until a view is picked.
async function allIssues(page: Pick<Page, 'addInitScript'>) {
  await page.addInitScript(() => {
    for (const board of ['ENG', 'DES', 'NOTES', 'PO', 'MT'])
      if (!localStorage.getItem(`docket.saved-view.${board}`)) localStorage.setItem(`docket.saved-view.${board}`, 'all');
  });
}

/** A board in a layout, or an issue's page. */
async function open(page: Page, layout?: 'To do' | 'Board' | 'List', path = '/docket/ENG') {
  await page.goto(path);
  // the screen says Docket until the board or issue is in
  await expect(page.getByRole('main').getByRole('heading', { level: 1 })).not.toHaveText('Docket');
  if (layout) {
    const pick = page.getByRole('radiogroup', { name: 'Layout' }).getByRole('radio', { name: layout });
    await pick.click();
    await expect(pick).toBeChecked();
  }
}

// A page as sara: her own context, her sign-in header.
async function asSara(browser: Browser) {
  const context = await browser.newContext({
    extraHTTPHeaders: { 'X-Agentlab-User': SARA },
    viewport: { width: 1400, height: 1000 },
  });
  await allIssues(context);
  return { context, page: await context.newPage() };
}

const card = (page: Page, title: string) => page.getByRole('main').getByRole('button', { name: title, exact: true });
const column = (page: Page, name: string) => page.getByRole('main').getByRole('region', { name: new RegExp(`^${name}\\b`) });
const property = (page: Page, name: string) =>
  page
    .getByRole('main')
    .getByRole('list', { name: 'Properties', exact: true })
    .getByRole('button', { name: new RegExp(`^${name}\\b`) });
/** A board's actions (Boards…, Members, Board settings) or an issue's (Copy link, Archive), first in the bar's More. */
const more = async (page: Page, item: string | RegExp) => {
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: item }).click();
};

test('the board: a column per status, a drag between columns with Undo; a failed call shows on its card @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await open(page, 'Board');
  for (const name of ['Backlog', 'Ready', 'Working', 'Review', 'Done']) await expect(column(page, name)).toBeVisible();
  const from = await card(page, 'Dark mode for the settings page').boundingBox();
  const to = await column(page, 'Ready').boundingBox();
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
  await expect(column(page, 'Ready').getByRole('button', { name: 'Dark mode for the settings page', exact: true })).toBeVisible();
  await page.locator('[data-slot="toast"]').getByRole('button', { name: 'Undo' }).first().click();
  await expect(
    column(page, 'Backlog').getByRole('button', { name: 'Dark mode for the settings page', exact: true }),
  ).toBeVisible();
  await expect(column(page, 'Ready').getByText(/failed: admin is not reachable/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('create an issue with C: a title, a description with a checklist, its properties as chips @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'List');
  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  const chips = dialog.getByRole('toolbar', { name: 'Properties and formatting' });
  await expect(chips.getByRole('button', { name: 'Board: Engineering' })).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Title' }).fill('Write the upgrade guide');
  await dialog.getByRole('textbox', { name: 'Description' }).fill('Steps:\n- [ ] list the breaking changes');
  // the unset properties wait behind More
  await chips.getByRole('button', { name: 'More', exact: true }).click();
  await chips.getByRole('button', { name: /^Priority/ }).click();
  await page.getByRole('dialog', { name: 'Priority' }).getByRole('button', { name: /^High/ }).click();
  await expect(chips.getByRole('button', { name: /High/ })).toBeVisible();
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(toast(page, /ENG-\d+ created/).getByRole('button', { name: 'Undo' })).toBeVisible();
  await card(page, 'Write the upgrade guide').click();
  await expect(page).toHaveURL(/\/docket\/ENG-\d+$/);
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Write the upgrade guide');
  await expect(property(page, 'Priority')).toContainText('High');
  const task = page.getByRole('main').getByRole('group', { name: 'Description' }).getByRole('checkbox');
  await expect(task).not.toBeChecked();
  await task.click(); // a checklist box ticks in place and saves
  await expect(task).toBeChecked();
  expect(errors).toEqual([]);
});

test('edit an issue on its page: the title, the priority, a sub-issue @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, undefined, '/docket/ENG-8');
  const title = page.getByRole('textbox', { name: 'Title' });
  await title.fill('Search issues by their Linear key or title');
  await title.press('Enter');
  await property(page, 'Priority').click();
  await page
    .getByRole('dialog', { name: 'Priority' })
    .getByRole('button', { name: /^Urgent/ })
    .click();
  await expect(property(page, 'Priority')).toContainText('Urgent');
  const sub = page.getByRole('main').getByRole('textbox', { name: /sub-issue/i });
  await sub.fill('Index the keys');
  await sub.press('Enter');
  await expect(page.getByRole('main').getByText('Index the keys')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Search issues by their Linear key or title');
  await expect(property(page, 'Priority')).toContainText('Urgent');
  expect(errors).toEqual([]);
});

test('comment and @mention: the teammate gets it on Docket @one-theme', async ({ page, browser }) => {
  const errors = await fresh(page);
  await open(page, undefined, '/docket/ENG-1');
  const box = page.getByRole('main').getByRole('textbox', { name: 'Comment' });
  await box.click();
  await box.pressSequentially('Can you try it on an iPad, @sa');
  await expect(page.getByRole('option', { name: /Sara/ }).first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(box).toHaveValue(/@sara /);
  await box.pressSequentially('? Safari first.');
  await page.getByRole('main').getByRole('button', { name: 'Comment', exact: true }).click();
  const mine = page.getByRole('main').getByRole('article', { name: 'Comment by You' }).filter({ hasText: 'try it on an iPad' });
  await expect(mine).toBeVisible();
  // sara: Needs you says Docket has something new for her
  const sara = await asSara(browser);
  await sara.page.goto('/');
  await expect(sara.page.getByText(/new on Docket for you/)).toBeVisible();
  await sara.context.close();
  expect(errors).toEqual([]);
});

test('decide a plan on its issue; a merge OK can be taken back within its 6 s @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, undefined, '/docket/ENG-4');
  const plan = page.getByRole('main').getByRole('region', { name: /^The plan waits for your OK/ });
  await plan.getByRole('button', { name: 'Approve the plan' }).click();
  await expect(plan).toBeHidden();
  await open(page, undefined, '/docket/ENG-5');
  const merge = () => page.getByRole('main').getByRole('region', { name: /^Ready to merge/ });
  await merge().getByRole('button', { name: 'Merge' }).click();
  await page.locator('[data-slot="toast"]').getByRole('button', { name: 'Undo' }).first().click();
  await expect(merge().getByRole('button', { name: 'Merge' })).toBeVisible();
});

test('a failed call to the agent says why on its issue, and Retry sends it again @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, undefined, '/docket/ENG-6');
  const main = page.getByRole('main');
  await expect(main.getByText(/admin is not reachable/).first()).toBeVisible();
  await main.getByRole('button', { name: 'Retry' }).click();
  await expect(main.getByRole('button', { name: 'Retry' })).toHaveCount(0);
});

test('select in the list, then change them all from the floating bar @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'List');
  const main = page.getByRole('main');
  await main.getByRole('checkbox', { name: 'Select “Passkey: the sign-in sheet”' }).check();
  await main.getByRole('checkbox', { name: 'Select “Passkey: recovery codes”' }).check();
  const bar = page.getByRole('toolbar', { name: '2 issues' });
  await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: 'Priority' }).click();
  await page
    .getByRole('dialog', { name: 'Priority' })
    .getByRole('button', { name: /^Urgent/ })
    .click();
  const rows = column(page, 'Backlog').getByRole('listitem');
  await expect(
    rows.filter({ hasText: 'Passkey: the sign-in sheet' }).getByRole('img', { name: 'Urgent priority' }),
  ).toBeVisible();
  await expect(rows.filter({ hasText: 'Passkey: recovery codes' }).getByRole('img', { name: 'Urgent priority' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
  expect(errors).toEqual([]);
});

test('a board opens on what is assigned to you, and keeps the view you pick', async ({ page }) => {
  await fresh(page, false, true);
  await open(page, 'Board');
  const view = page.getByRole('main').getByRole('button', { name: /^View:/ });
  await expect(view).toHaveAccessibleName('View: Assigned to me');
  await expect(card(page, 'Search issues by their Linear key')).toBeVisible();
  await expect(card(page, 'Passkey: the sign-in sheet')).toHaveCount(0); // sara's
  await view.click();
  await page.getByRole('menuitemradio', { name: /^All/ }).click();
  await expect(card(page, 'Passkey: the sign-in sheet')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('main').getByRole('button', { name: /^View:/ })).toHaveAccessibleName('View: All');
});

test('an issue’s address opens its page, and Back returns to the board @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'List');
  await card(page, 'Retry failed webhook deliveries with backoff').click();
  await expect(page).toHaveURL(/\/docket\/ENG-4$/);
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Retry failed webhook deliveries with backoff');
  await page.goBack();
  await expect(page).toHaveURL(/\/docket\/ENG$/);
  await expect(card(page, 'Retry failed webhook deliveries with backoff')).toBeVisible();
  // a key in any case finds it
  await page.goto('/docket/eng-5');
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Rate-limit the public API');
});

test('"/" searches the board, in descriptions too @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'List');
  await page.keyboard.press('/');
  const search = page.getByRole('main').getByRole('searchbox', { name: 'Search issues' });
  await expect(search).toBeFocused();
  await search.fill('exponential backoff');
  await expect(card(page, 'Retry failed webhook deliveries with backoff')).toBeVisible();
  await expect(card(page, 'Passkey: the sign-in sheet')).toHaveCount(0);
});

test('a board you only read: it says so, and offers no new issue @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, undefined, '/docket/DES');
  await expect(page.getByRole('main').getByText('You can read this board')).toBeVisible();
  await expect(page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'New issue' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a private board is its owner’s alone: an admin sees how much is on it, never what @one-theme', async ({
  page,
  browser,
}) => {
  await fresh(page);
  await open(page, 'List');
  await expect(page.getByRole('main').getByText('Sara’s private board')).toBeVisible();
  await expect(page.getByText('Sara’s notes')).toHaveCount(0);
  await page.goto('/docket/NOTES');
  await expect(page.getByText('No board NOTES for you')).toBeVisible();
  await page.goto('/docket/NOTES-1');
  await expect(page.getByText('Ask about the offsite dates')).toHaveCount(0);
  const sara = await asSara(browser);
  await sara.page.goto('/docket/NOTES');
  await expect(card(sara.page, 'Ask about the offsite dates')).toBeVisible();
  await sara.context.close();
});

test('no board yet: what a board is, and the ways to start one @one-theme', async ({ page }) => {
  const errors = await fresh(page, true);
  await page.goto('/docket');
  const main = page.getByRole('main');
  await expect(main.getByText('No boards yet')).toBeVisible();
  await expect(main.getByRole('button', { name: 'Import from Linear' })).toBeVisible();
  await main.getByRole('button', { name: 'New private board' }).click();
  const made = page.getByRole('dialog', { name: 'New board' });
  await made.getByRole('textbox', { name: 'Board name' }).fill('My things');
  await expect(made.getByRole('textbox', { name: 'Key' })).toHaveValue('MT');
  await made.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/docket\/MT$/);
  await expect(main.getByText('No issues yet')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a team board: made from Boards…, a person added as a viewer; they read it and can only comment @one-theme', async ({
  page,
  browser,
}) => {
  const errors = await fresh(page);
  await open(page, 'List');
  await more(page, 'Boards…');
  await page.getByRole('dialog', { name: 'Boards' }).getByRole('button', { name: 'New team board…' }).click();
  const made = page.getByRole('dialog', { name: 'New board' });
  await made.getByRole('textbox', { name: 'Board name' }).fill('Platform Ops');
  await expect(made.getByRole('textbox', { name: 'Key' })).toHaveValue('PO');
  await made.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/docket\/PO$/);
  await more(page, 'Members');
  await expect(page).toHaveURL(/\/docket\/PO\/settings\/members$/);
  await page.getByRole('main').getByRole('button', { name: 'Add a person' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Sara/ }).click();
  const sara = page.getByRole('main').getByRole('listitem').filter({ hasText: 'Sara' });
  await expect(sara).toBeVisible();
  await sara.getByRole('button', { name: /^Role/ }).click();
  await page.getByRole('menuitemradio', { name: /^Viewer/ }).click();
  await expect(sara).toContainText('Viewer');
  await open(page, undefined, '/docket/PO');
  // the board itself, not only its name from the list of boards: its keys are on once it is in
  await expect(page.getByRole('main').getByText('No issues yet')).toBeVisible();
  await page.keyboard.press('c');
  await page.getByRole('dialog', { name: 'New issue' }).getByRole('textbox', { name: 'Title' }).fill('Rotate the keys');
  await page.getByRole('dialog', { name: 'New issue' }).getByRole('button', { name: 'Create', exact: true }).click();
  await expect(card(page, 'Rotate the keys')).toBeVisible();
  const them = await asSara(browser);
  await them.page.goto('/docket/PO-1');
  const main = them.page.getByRole('main');
  await expect(main.getByRole('group', { name: 'Title' })).toHaveText('Rotate the keys'); // read, not a field
  await expect(main.getByRole('textbox', { name: 'Title' })).toHaveCount(0);
  await main.getByRole('textbox', { name: 'Comment' }).fill('Which keys first?');
  await main.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(main.getByRole('article', { name: 'Comment by You' })).toBeVisible();
  await them.context.close();
  expect(errors).toEqual([]);
});

test('board settings: Board, Agents and Linear, each a page @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'List');
  await more(page, 'Board settings');
  await expect(page).toHaveURL(/\/docket\/ENG\/settings$/);
  const main = page.getByRole('main');
  for (const part of ['Board', 'Agents', 'Linear'])
    await expect(main.getByRole('link', { name: new RegExp(`^${part}`) }).first()).toBeVisible();
  await main
    .getByRole('link', { name: /^Agents/ })
    .first()
    .click();
  await expect(main.getByRole('radiogroup', { name: 'How much do agents do on their own?' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('archive: Undo brings it back at once @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, undefined, '/docket/ENG-8');
  await more(page, 'Archive');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Archive' }).click();
  await expect(page).toHaveURL(/\/docket\/ENG$/);
  await toast(page, 'Archived ENG-8.').getByRole('button', { name: 'Undo' }).click();
  await expect(toast(page, 'ENG-8 is back.')).toBeVisible();
});

for (const width of [390, 320])
  test(`a phone at ${width}: a new issue fills the screen with its chips on a bar, nothing sideways @phone @keyboard`, async ({
    page,
  }, info) => {
    test.skip(!isPhone(info));
    const errors = await fresh(page);
    await page.setViewportSize({ width, height: 700 });
    await open(page);
    await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'New issue' }).tap();
    const dialog = page.getByRole('dialog', { name: 'New issue' });
    await expect(dialog.getByRole('textbox', { name: 'Title' })).toBeFocused();
    const chips = dialog.getByRole('toolbar', { name: 'Properties and formatting' });
    await expect(chips.getByRole('button', { name: 'Board: Engineering' })).toBeVisible();
    // the tab bar steps aside while typing
    await expect(page.getByRole('navigation', { name: 'Places' })).toBeHidden();
    const box = await dialog.boundingBox();
    expect(box?.width).toBeGreaterThan(width - 24);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await dialog.getByRole('textbox', { name: 'Title' }).fill('From the phone');
    await dialog.getByRole('button', { name: 'Create', exact: true }).tap();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('navigation', { name: 'Places' })).toBeVisible();
    expect(errors).toEqual([]);
  });

test('a phone’s To do: what is yours first, a tap opens an issue @phone', async ({ page }) => {
  await fresh(page, false, true);
  await open(page); // a phone opens on its To do
  await expect(page.getByRole('main').getByRole('region').first()).toHaveAccessibleName('Needs you');
  await card(page, 'Rate-limit the public API').click();
  await expect(page).toHaveURL(/\/docket\/ENG-5$/);
});
