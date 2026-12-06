import { expect, test, type APIResponse, type Browser, type Locator, type Page } from '@playwright/test';

// Docket over each hub's own real Docket service (apps/docket/test/instance.ts), seeded with: Engineering (ENG), the
// admin's team board with sara a member and agent admin working two issues (a plan and a merge wait on the admin, a
// call to it failed); Design (DES), sara's, where the admin is a viewer; and sara's private board. Each test puts the
// seed back first, so the clicks really change it. The page is the admin's; a context with sara's header is sara's.

const SARA = 'sara@example.com';

// Headless WebKit has no GPU here: it draws backdrop filters in software, the scroll edges' stacked blurs at about a
// frame a second, and every click (it waits for a still frame) and transition waits on frames. iOS draws them on its
// GPU, and the WebKit tests check what the keyboard moves, not the frosting: they run without them.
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

async function open(page: Page, view?: 'todo' | 'board' | 'list', path = '/docket/ENG') {
  // the first time only: a reload keeps what the page chose since
  if (view)
    await page.addInitScript((v) => {
      if (!sessionStorage.getItem('docket.seeded')) {
        localStorage.setItem('docket.view', v);
        sessionStorage.setItem('docket.seeded', '1');
      }
    }, view);
  await page.goto(path);
  // an issue's address opens its panel, which hides the page under it
  const shown = /-\d+$/.test(path)
    ? sheet(page).getByRole('textbox', { name: 'Title', exact: true })
    : page.getByRole('button', { name: 'New issue', exact: true }).first();
  await expect(shown).toBeVisible();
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

const card = (page: Page, title: string) => page.getByRole('button', { name: title, exact: true });
const column = (page: Page, name: string) => page.getByRole('region', { name });
const sheet = (page: Page) => page.getByRole('dialog');
// an option's name is its label, then its hint (a key, a handle)
const option = (page: Page, name: string) =>
  page.getByRole('option', { name: new RegExp(`^${name.replace(/[()]/g, String.raw`\$&`)}(?![A-Za-z])`) });

test('the board: a column per status, a drag between columns with Undo @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'board');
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
  await expect(page.getByText(/Undo for \d s/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(
    column(page, 'Backlog').getByRole('button', { name: 'Dark mode for the settings page', exact: true }),
  ).toBeVisible();
  // a failed call to the agent shows on its card
  await expect(column(page, 'Ready').getByText(/failed: admin is not reachable/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('create an issue with C: a title, a Markdown description with a checklist, its properties @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'list');
  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await expect(dialog.getByRole('button', { name: /^Board: Engineering/ })).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Issue title' }).fill('Write the upgrade guide');
  await dialog.getByRole('textbox', { name: 'Description' }).fill('Steps:\n- [ ] list the breaking changes');
  // the unset properties wait behind More
  await expect(dialog.getByRole('button', { name: /^Priority:/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'More', exact: true }).click();
  await dialog.getByRole('button', { name: /^Priority:/ }).click();
  await option(page, 'High').click();
  await dialog.getByRole('button', { name: /^Labels:/ }).click();
  await option(page, 'api').click();
  await page.keyboard.press('Escape');
  await expect(dialog.getByRole('button', { name: 'Labels: api' })).toBeVisible();
  await dialog.getByRole('button', { name: /^Assignee:/ }).click();
  await option(page, 'Sara').click();
  await dialog.getByRole('textbox', { name: 'Issue title' }).press('ControlOrMeta+Enter');
  await expect(dialog).toHaveCount(0);
  // the new issue opens, and can be taken back
  const panel = sheet(page);
  await expect(panel.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Write the upgrade guide');
  await expect(page.getByText(/Undo for \d s/).first()).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Priority: High' })).toBeVisible();
  await expect(panel.getByRole('button', { name: /^Assignee: Sara/ })).toBeVisible();
  const task = panel.getByRole('region', { name: 'Description' }).getByRole('checkbox');
  await expect(task).not.toBeChecked();
  await task.click(); // a checklist box ticks in place and saves
  await expect(task).toBeChecked();
  expect(errors).toEqual([]);
});

test('edit an issue: the title, the priority, the assignee as an agent in a companion role, a sub-issue @one-theme', async ({
  page,
}) => {
  await fresh(page);
  await open(page, 'list', '/docket/ENG-7');
  const panel = sheet(page);
  const title = panel.getByRole('textbox', { name: 'Title', exact: true });
  await expect(title).toHaveValue('Dark mode for the settings page');
  await title.fill('Dark mode for every settings page');
  await title.press('Enter');
  await panel.getByRole('button', { name: /^Priority:/ }).click();
  await option(page, 'Urgent').click();
  await expect(panel.getByRole('button', { name: 'Priority: Urgent' })).toBeVisible();
  await panel.getByRole('button', { name: /^Assignee:/ }).click();
  await option(page, 'QA (admin)').click();
  await expect(panel.getByRole('button', { name: /^Assignee: QA \(admin\)/ })).toBeVisible();
  await expect(panel.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Ready ENG-1 / })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await page.reload();
  await expect(card(page, 'Dark mode for every settings page')).toBeVisible(); // Docket kept it

  // the passkey issue has two sub-issues, and takes a third
  await card(page, 'Sign in with a passkey').click();
  const subs = sheet(page).getByRole('region', { name: 'Sub-issues' });
  await expect(subs.getByRole('listitem')).toHaveCount(2);
  await subs.getByRole('textbox', { name: 'New sub-issue' }).fill('Passkey: a help page');
  await page.keyboard.press('Enter');
  await expect(subs.getByRole('listitem')).toHaveCount(3);
  await expect(subs.getByRole('heading', { name: /0\/3/ })).toBeVisible();
});

test('comment and @mention: a teammate gets it in their inbox, a companion is asked on the writer’s agent @one-theme', async ({
  page,
  browser,
}) => {
  const errors = await fresh(page);
  await open(page, 'list', '/docket/ENG-1');
  const panel = sheet(page);
  const box = panel.getByRole('textbox', { name: 'Comment' });
  await box.click();
  await box.pressSequentially('Can you try it on an iPad, @sa');
  await expect(page.getByRole('listbox', { name: 'Mention' }).getByRole('option', { name: /Sara/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(box).toHaveValue('Can you try it on an iPad, @sara ');
  await box.pressSequentially('? And @q');
  await page.keyboard.press('Enter');
  await box.press('ControlOrMeta+Enter');
  const mine = panel.getByRole('article', { name: 'Comment by You' }).filter({ hasText: 'try it on an iPad' });
  await expect(mine).toBeVisible();
  await expect(mine.getByText(/QA/)).toBeVisible(); // the companion's run, waiting on agent admin

  // the owner's own comment: edit it, react
  await mine.getByRole('button', { name: 'More for the comment by You' }).first().click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const edit = mine.getByRole('textbox', { name: 'Edit the comment' });
  await edit.fill('Can you try it on an iPad, @sara? Safari first.');
  await edit.press('ControlOrMeta+Enter');
  await expect(mine.getByText('(edited)')).toBeVisible();
  await mine.getByRole('button', { name: 'Add a reaction' }).first().click();
  await page.getByRole('menuitem', { name: '👍' }).click();
  await expect(mine.getByRole('button', { name: /^👍 1/ })).toBeVisible();

  // sara: Needs you shows it, the inbox names it and opens the issue
  const sara = await asSara(browser);
  await sara.page.goto('/');
  await expect(sara.page.getByText(/new on Docket for you/)).toBeVisible();
  await sara.page.goto('/docket/ENG');
  await sara.page.getByRole('button', { name: /^Inbox/ }).click();
  await sara.page
    .getByRole('button', { name: /Admin mentioned you\s*ENG-1/ })
    .first()
    .click();
  await expect(sheet(sara.page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Sign in with a passkey');
  await sara.context.close();
  expect(errors).toEqual([]);
});

test('decide a plan, and take back a merge OK within its 6 s @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'board');
  await card(page, 'Retry failed webhook deliveries with backoff').click();
  const asks = sheet(page).getByRole('region', { name: 'Needs you' });
  await expect(asks.getByText(/plan/i).first()).toBeVisible();
  await asks.getByRole('button', { name: 'Approve' }).click();
  await expect(sheet(page).getByRole('region', { name: 'Needs you' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);

  await card(page, 'Rate-limit the public API').click();
  await expect(sheet(page).getByRole('link', { name: /#42/ })).toBeVisible();
  await sheet(page).getByRole('button', { name: 'Merge', exact: true }).click();
  await expect(page.getByText(/Merges in \d s/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).first().click();
  await expect(sheet(page).getByRole('button', { name: 'Merge', exact: true })).toBeVisible();
});

test('a failed call to the agent says why on its issue, and Retry sends it again @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'list', '/docket/ENG-6');
  const jobs = sheet(page).getByRole('region', { name: 'Calls that did not go through' });
  await expect(jobs.getByText(/admin is not reachable/)).toBeVisible();
  await jobs.getByRole('button', { name: 'Retry' }).click();
  await expect(jobs).toHaveCount(0);
  // the start it waits on is asked once, in Needs you
  await expect(sheet(page).getByRole('region', { name: 'Needs you' }).getByRole('button', { name: 'Start' })).toBeVisible();
  await expect(sheet(page).getByRole('button', { name: 'Start now' })).toHaveCount(0);
});

test('select with X and Shift, then change them all from the floating bar and the keys @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'list');
  await page.keyboard.press('j');
  await page.keyboard.press('x');
  await page.keyboard.press('Shift+j');
  const bar = page.getByRole('toolbar', { name: 'Selected issues' });
  await expect(bar).toContainText('2');
  await page.getByRole('checkbox', { name: 'Select “Search issues by their Linear key”' }).click();
  await expect(bar).toContainText('3');
  await page.keyboard.press('p');
  await option(page, 'Urgent').click();
  await expect(page.getByText('Changed 3 issues.').first()).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0); // the priority picker has faded
  await bar.getByRole('button', { name: 'Labels' }).click();
  await option(page, 'bug').click();
  await page.keyboard.press('Escape');
  const row = page.getByRole('listitem').filter({ has: card(page, 'Search issues by their Linear key') });
  await expect(row.getByText('bug')).toBeVisible();
  await page.keyboard.press('Escape'); // the selection goes
  await expect(bar).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('the command bar, views (My issues, a shared view) and the list @one-theme', async ({ page, browser }) => {
  await fresh(page);
  await open(page, 'board');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Command bar' }).fill('list');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('list', { name: 'Working' }).getByRole('listitem')).toHaveCount(1);
  await expect(page.getByRole('dialog')).toHaveCount(0); // the bar has faded

  await page.getByRole('radio', { name: 'Assigned to me' }).click();
  await expect(card(page, 'Rate-limit the public API')).toBeVisible(); // admin's agent's
  await expect(card(page, 'Sign in with a passkey')).toHaveCount(0); // sara's

  // a view for the whole board: urgent ones, from the Filter sheet
  await page.getByRole('radio', { name: 'All', exact: true }).click();
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  const filter = page.getByRole('dialog', { name: 'Filter' });
  await filter.getByRole('button', { name: 'Priority', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Urgent' }).click();
  await expect(page.getByRole('button', { name: 'Filter, 1 on' })).toBeVisible();
  await filter.getByRole('button', { name: 'Save as a view' }).click();
  await page.getByRole('textbox', { name: 'View name' }).fill('Fires');
  await page.getByRole('switch', { name: 'Share with the board' }).click();
  await page.getByRole('button', { name: 'Save view' }).click();
  await expect(page.getByText(/Fires/).first()).toBeVisible();

  const sara = await asSara(browser);
  await sara.page.goto('/docket/ENG');
  await expect(sara.page.getByRole('radio', { name: /Fires/ })).toBeVisible();
  await sara.context.close();

  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Command bar' }).fill('ENG-5');
  await page.keyboard.press('Enter');
  await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Rate-limit the public API');
});

test('a link to an issue opens its board with its panel, and closing it keeps the board @one-theme', async ({ page }) => {
  await fresh(page);
  await page.goto('/docket/eng-5');
  await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Rate-limit the public API');
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/docket\/ENG$/);
});

test('a team board: made, a person added, their role changed; a viewer reads it and can only comment @one-theme', async ({
  page,
  browser,
}) => {
  const errors = await fresh(page);
  await open(page, 'list');
  await page
    .getByRole('button', { name: /^Engineering/ })
    .first()
    .click();
  await page.getByRole('menuitemradio', { name: 'New team board…' }).click();
  const made = page.getByRole('dialog', { name: 'New board' });
  await made.getByRole('textbox', { name: 'Board name' }).fill('Platform Ops');
  await expect(made.getByRole('textbox', { name: 'Key' })).toHaveValue('PO');
  await made.getByRole('button', { name: 'Create board' }).click();
  await expect(page).toHaveURL(/\/docket\/PO$/);
  await expect(page.getByRole('region', { name: 'An empty board' })).toBeVisible();

  await page.getByRole('button', { name: 'Add people' }).click();
  const members = sheet(page);
  await members.getByRole('button', { name: 'Add a person' }).click();
  await option(page, 'Sara').click();
  await expect(members.getByText('@sara')).toBeVisible();
  await members.getByRole('button', { name: 'Member', exact: true }).click();
  await page.getByRole('menuitemradio', { name: /^Viewer/ }).click();
  await expect(members.getByRole('button', { name: 'Viewer', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'New issue', exact: true }).first().click();
  await page.getByRole('dialog', { name: 'New issue' }).getByRole('textbox', { name: 'Issue title' }).fill('Rotate the keys');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Rotate the keys');

  // sara, a viewer: the board reads, nothing on it changes, a comment goes
  const sara = await asSara(browser);
  await sara.page.goto('/docket/PO-1');
  const panel = sheet(sara.page);
  await expect(panel.getByRole('heading', { name: 'Rotate the keys' })).toBeVisible();
  await expect(panel.getByRole('textbox', { name: 'Title', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: /^Status:/ })).toHaveCount(0);
  await panel.getByRole('textbox', { name: 'Comment' }).fill('Which keys first?');
  await panel.getByRole('textbox', { name: 'Comment' }).press('ControlOrMeta+Enter');
  await expect(panel.getByRole('article', { name: 'Comment by You' })).toBeVisible();
  await sara.page.keyboard.press('Escape');
  await expect(sara.page.getByText('You can read this board')).toBeVisible();
  await expect(sara.page.getByRole('button', { name: 'New issue', exact: true })).toHaveCount(0);
  await sara.context.close();
  expect(errors).toEqual([]);
});

test('a private board is its owner’s alone: an admin sees how much is on it, never what @one-theme', async ({
  page,
  browser,
}) => {
  await fresh(page);
  await open(page, 'list');
  await page
    .getByRole('button', { name: /^Engineering/ })
    .first()
    .click();
  await expect(page.getByRole('menuitemradio', { name: /Sara’s notes/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  // the counts, never its name
  await expect(page.getByText('Sara’s private board')).toBeVisible();
  await expect(page.getByText('Sara’s notes')).toHaveCount(0);
  await page.goto('/docket/NOTES');
  await expect(page.getByText('No board NOTES for you')).toBeVisible();
  await page.goto('/docket/NOTES-1');
  await expect(page.getByText('Ask about the offsite dates')).toHaveCount(0);

  const sara = await asSara(browser);
  await sara.page.goto('/docket/NOTES');
  await expect(card(sara.page, 'Ask about the offsite dates')).toBeVisible();
  await expect(sara.page.getByRole('button', { name: /^Members/ })).toHaveCount(0); // nobody else to add
  await sara.context.close();
});

test('no board yet: what a board is, and the two ways to start one @one-theme', async ({ page }) => {
  const errors = await fresh(page, true);
  await page.goto('/docket');
  await expect(page.getByRole('region', { name: 'No boards yet' })).toBeVisible();
  await page.getByRole('button', { name: 'New private board' }).click();
  const made = page.getByRole('dialog', { name: 'New board' });
  await expect(made.getByRole('radio', { name: 'Private' })).toBeChecked();
  await made.getByRole('textbox', { name: 'Board name' }).fill('My things');
  await made.getByRole('button', { name: 'Create board' }).click();
  await expect(page).toHaveURL(/\/docket\/MT$/);
  await expect(page.getByRole('region', { name: 'An empty board' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('board settings: Board, Agents and Linear; a preset for the pipeline, each setting in Fine-tune @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await open(page, 'list');
  await page.getByRole('button', { name: 'More', exact: true }).first().click();
  await page.getByRole('menuitem', { name: 'Board settings' }).click();
  const settings = sheet(page);
  await expect(settings.getByRole('radio')).toHaveText(['Board', 'Agents', 'Linear']);
  // Board: the repository among the agent's workspace's, by its folder
  await expect(settings.getByRole('button', { name: 'app', exact: true })).toBeVisible();
  await settings.getByRole('button', { name: 'Customize' }).click();
  await settings.getByRole('button', { name: /^Statuses/ }).click();
  await expect(settings.getByRole('textbox', { name: 'Name of Ready' })).toBeVisible();
  await settings.getByRole('button', { name: 'Board', exact: true }).click();

  await settings.getByRole('radio', { name: 'Agents' }).click();
  await expect(settings.getByRole('switch', { name: 'Agents work here' })).toBeChecked();
  const question = settings.getByRole('radiogroup', { name: 'How much do agents do on their own?' });
  // the seed's starts wait on a Start, with Balanced's plans and merges: no preset, so Custom
  await expect(settings.getByText(/^Custom: agents ask before they start/)).toBeVisible();
  await settings.getByRole('button', { name: 'Fine-tune' }).click();
  const merging = settings.getByRole('radiogroup', { name: 'Merging' });
  await expect(merging.getByRole('radio', { name: 'Ask' })).toBeChecked(); // merges wait on the owner's OK
  await question.getByRole('radio', { name: 'Balanced' }).click();
  await expect(question.getByRole('radio', { name: 'Balanced' })).toBeChecked();
  await question.getByRole('radio', { name: 'Careful' }).click();
  await expect(settings.getByRole('radiogroup', { name: 'Starting' }).getByRole('radio', { name: 'Ask' })).toBeChecked();
  // a setting of its own makes it Custom
  await merging.getByRole('radio', { name: 'Never' }).click();
  await expect(settings.getByText(/^Custom: /)).toBeVisible();

  await settings.getByRole('radio', { name: 'Linear' }).click();
  await expect(settings.getByRole('textbox', { name: /Linear API key/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a board opens on what is assigned to you, and keeps the view you pick', async ({ page }) => {
  const errors = await fresh(page, false, true);
  await open(page, 'list');
  await expect(page.getByRole('radio', { name: 'Assigned to me' })).toBeChecked();
  await expect(card(page, 'Rate-limit the public API')).toBeVisible(); // admin's agent's
  await expect(card(page, 'Sign in with a passkey')).toHaveCount(0); // sara's
  await page.getByRole('radio', { name: 'All', exact: true }).click();
  await expect(card(page, 'Sign in with a passkey')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('radio', { name: 'All', exact: true })).toBeChecked();
  expect(errors).toEqual([]);
});

for (const width of [390, 320])
  test(`a phone at ${width}: the list, pickers as sheets, select and bulk edit, nothing sideways @phone`, async ({ page }) => {
    const errors = await fresh(page);
    await page.setViewportSize({ width, height: 800 });
    await open(page, 'list');
    const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    await expect(page.getByRole('list', { name: 'Ready' })).toBeVisible();
    expect(await sideways()).toBeLessThanOrEqual(0);

    await card(page, 'Search issues by their Linear key').click();
    const panel = sheet(page);
    await expect(panel.getByRole('textbox', { name: 'Title', exact: true })).toBeVisible();
    // pressed from the keyboard: a tap while the sheet still rises scrolls it, which it takes as a swipe away
    const status = panel.getByRole('button', { name: /^Status:/ });
    await expect(status).toBeInViewport();
    await status.evaluate((el) => {
      el.focus({ preventScroll: true });
    });
    await page.keyboard.press('Enter');
    await page.getByRole('combobox', { name: 'Status' }).fill('done');
    await page.keyboard.press('Enter');
    await expect(panel.getByRole('button', { name: 'Status: Done' })).toBeVisible();
    await expect(async () => {
      await page.keyboard.press('Escape');
      await expect(sheet(page)).toHaveCount(0, { timeout: 1000 });
    }).toPass();

    // a long press selects; the rows show their boxes from then on
    await card(page, 'Dark mode for the settings page').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select “Passkey: recovery codes”' }).click();
    const bar = page.getByRole('toolbar', { name: 'Selected issues' });
    await expect(bar).toContainText('2');
    const box = await bar.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
    await bar.getByRole('button', { name: 'Priority' }).click();
    await page.getByRole('combobox', { name: 'Priority' }).fill('urgent');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Changed 2 issues.').first()).toBeVisible();
    expect(await sideways()).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });

// iOS's keyboard as WebKit and Chromium can't draw it: the visual viewport made that much shorter
const KEYBOARD = 336;
async function keyboardUp(page: Page, height: number) {
  await page.evaluate((h) => {
    const v = window.visualViewport;
    if (!v) return;
    Object.defineProperty(v, 'height', { configurable: true, get: () => h });
    v.dispatchEvent(new Event('resize'));
  }, height);
}
const bottomOf = async (l: Locator) => {
  const b = await l.boundingBox();
  return b ? b.y + b.height : Number.NaN;
};

for (const width of [390, 320])
  test(`a phone at ${width}: a new issue fills the screen, its chips and keys ride the keyboard, nothing floats over it @phone @keyboard`, async ({
    page,
  }) => {
    const errors = await fresh(page);
    const height = 800;
    await page.setViewportSize({ width, height });
    await open(page);
    const tabs = page.locator('[aria-label="Sections"]');
    await expect(tabs).toBeVisible();
    // a text field has the keyboard: the tab bar and the search circle step aside
    await page.getByRole('button', { name: 'Search issues', exact: true }).click();
    await expect(page.getByRole('searchbox', { name: 'Search issues' })).toBeFocused();
    await expect(tabs).toBeHidden();
    await page.getByRole('searchbox', { name: 'Search issues' }).blur();
    await expect(tabs).toBeVisible();

    await page.getByRole('button', { name: 'New issue', exact: true }).first().click();
    const form = page.getByRole('dialog', { name: 'New issue' });
    await expect(form).toBeVisible();
    await expect(tabs).toBeHidden();
    const box = await form.boundingBox();
    expect(box && [box.x, box.width]).toEqual([0, width]);
    const submit = form.getByRole('button', { name: 'Create issue' });
    await expect(submit).toBeDisabled();
    await form.getByRole('textbox', { name: 'Issue title' }).fill('Write the upgrade guide');
    await expect(submit).toBeEnabled();

    const keyboardTop = height - KEYBOARD;
    await keyboardUp(page, keyboardTop);
    const keys = form.getByRole('toolbar', { name: 'Formatting' });
    const chips = form.getByRole('group', { name: 'Properties', exact: true });
    // once the sheet has settled on the keyboard's top
    await expect
      .poll(async () => {
        const bottom = await bottomOf(keys);
        return bottom > keyboardTop - 24 && bottom <= keyboardTop + 0.5;
      })
      .toBe(true);
    expect(await bottomOf(chips)).toBeLessThanOrEqual(((await keys.boundingBox())?.y ?? 0) + 0.5);
    expect(await page.evaluate(() => window.scrollY)).toBe(0); // the page never scrolls behind it
    for (const name of ['Issue title', 'Description']) {
      const size = await form.getByRole('textbox', { name }).evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
      expect(size).toBeGreaterThanOrEqual(16); // so iOS doesn't zoom into it
    }

    // the keys write Markdown at the caret; @ opens the mention list
    // by its label: while it lists mentions the field is a combobox
    const description = form.getByLabel('Description', { exact: true });
    await description.fill('Steps');
    await keys.getByRole('button', { name: 'Checklist' }).click();
    await expect(description).toHaveValue('- [ ] Steps');
    await expect(description).toBeFocused();
    await keys.getByRole('button', { name: 'Mention' }).click();
    await expect(description).toHaveValue('- [ ] Steps @');
    await expect(page.getByRole('listbox', { name: 'Mention' })).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(description).toHaveValue(/^- \[ \] Steps @\S+ $/);

    // the board is the pill atop the sheet, as Linear's team; a chip opens its picker as a sheet with a search
    await expect(form.getByRole('button', { name: /^Board: Engineering/ })).toBeInViewport();
    await chips.getByRole('button', { name: 'More', exact: true }).click();
    await chips.getByRole('button', { name: /^Priority:/ }).click();
    await page.getByRole('combobox', { name: 'Priority' }).fill('high');
    await page.keyboard.press('Enter');
    await expect(chips.getByRole('button', { name: 'Priority: High' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

    // ↑ creates it, and the new issue shows with Undo
    await submit.click();
    await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Write the upgrade guide');
    await expect(page.getByText(/Undo for \d s/).first()).toBeVisible();
    expect(errors).toEqual([]);
  });

test('"/" searches the board, in descriptions and comments too; "?" lists the keys @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'list');
  await page.keyboard.press('/');
  const search = page.getByRole('searchbox', { name: 'Search issues' });
  await expect(search).toBeFocused();
  await search.fill('exponential'); // in a description only
  await expect(card(page, 'Retry failed webhook deliveries with backoff')).toBeVisible();
  await expect(card(page, 'Dark mode for the settings page')).toHaveCount(0);
  await search.fill('safari'); // in a comment only
  await expect(card(page, 'Sign in with a passkey')).toBeVisible();
  await search.fill('');
  await search.blur();
  await page.keyboard.press('?');
  const keys = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(keys).toContainText('Search issues');
  await page.keyboard.press('Escape');
  await expect(keys).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a phone’s new issue keeps its title over a long description, scrolled down and back up @phone @keyboard', async ({
  page,
}) => {
  const errors = await fresh(page);
  const height = 800;
  await page.setViewportSize({ width: 390, height });
  await open(page);
  await page.getByRole('button', { name: 'New issue', exact: true }).first().click();
  const form = page.getByRole('dialog', { name: 'New issue' });
  const title = form.getByRole('textbox', { name: 'Issue title' });
  await title.fill('Audit the agent-facing text');
  await keyboardUp(page, height - KEYBOARD);
  const lines = Array.from({ length: 40 }, (_, i) => `${i + 1}. A line long enough to wrap on a phone, and then some.`);
  await form.getByLabel('Description', { exact: true }).fill(lines.join('\n'));
  const scroller = form.locator('[data-dock]').locator('..');
  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(title).not.toBeInViewport();
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(title).toBeInViewport();
  expect((await title.boundingBox())?.height ?? 0).toBeGreaterThan(20);
  await title.focus();
  await expect(title).toBeFocused();
  await expect(title).toHaveValue('Audit the agent-facing text');
  expect(errors).toEqual([]);
});

test('a phone’s issue page: back, its properties as chips under the title, the composer on the keyboard @phone @keyboard', async ({
  page,
}) => {
  const errors = await fresh(page);
  const height = 800;
  await page.setViewportSize({ width: 390, height });
  await open(page, undefined, '/docket/ENG-4');
  const panel = sheet(page);
  const box = await panel.boundingBox();
  expect(box && [box.x, box.width]).toEqual([0, 390]);
  await expect(panel.getByRole('button', { name: 'Back', exact: true })).toBeVisible();
  const chips = panel.getByRole('group', { name: 'Properties', exact: true });
  await expect(chips.getByRole('button', { name: /^Status:/ })).toBeVisible();
  await expect(chips.getByRole('button', { name: /^Priority: Urgent/ })).toBeVisible();

  const comment = panel.getByRole('textbox', { name: 'Comment' });
  await comment.click();
  await keyboardUp(page, height - KEYBOARD);
  const dock = panel.getByRole('group', { name: 'Comment' });
  await expect.poll(() => bottomOf(dock)).toBeLessThanOrEqual(height - KEYBOARD + 0.5);
  expect(await bottomOf(dock)).toBeGreaterThan(height - KEYBOARD - 24);
  await comment.fill('Looks right to me.');
  await expect(dock.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
  await dock.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(panel.getByRole('article', { name: 'Comment by You' }).filter({ hasText: 'Looks right to me.' })).toBeVisible();
  await panel.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(sheet(page)).toHaveCount(0);
  expect(errors).toEqual([]);
});

// To do's every state from the seed and a run the seed has no agent for: an agent working an issue with its live step,
// and one merged with its PR (`only`: keep just these issues, for the empty state)
async function withStates(page: Page, only?: (title: string) => boolean) {
  await page.route(/\/api\/docket\/board\?board=ENG$/, async (route) => {
    let res: APIResponse;
    let d: { statuses: { id: string; name: string }[]; issues: Record<string, unknown>[] };
    try {
      res = await route.fetch();
      d = (await res.json()) as typeof d;
    } catch {
      return; // a refetch the page dropped (closed or moved on) before its answer came: nothing left to answer
    }
    const id = (name: string) => d.statuses.find((s) => s.name === name)?.id ?? '';
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const patch: Record<string, Record<string, unknown>> = {
      'Dark mode for the settings page': {
        status: id('Working'),
        assignee: { kind: 'agent', agent: 'admin' },
        assigneeName: 'admin',
        stage: 'working',
        note: 'Checking 4 places · 6 people',
        waitsOn: '',
        blocked: false,
      },
      'Export issues as CSV': {
        stage: 'merged',
        pr: { repo: 'example/app', number: 41, url: 'https://github.com/example/app/pull/41' },
        entered: Date.now() - 2 * 3_600_000,
      },
      'Passkey: recovery codes': { status: id('Ready'), due: day(2), assignee: null, assigneeName: '' },
      'Passkey: the sign-in sheet': {
        status: id('Working'),
        assignee: { kind: 'agent', agent: 'admin' },
        assigneeName: 'admin',
        stage: 'failed',
        note: 'The tests failed on Safari',
        waitsOn: 'stuck',
      },
    };
    d.issues = d.issues.map((c) => ({ ...c, ...patch[String(c.title)] })).filter((c) => !only || only(String(c.title)));
    await route.fulfill({ response: res, json: d });
  });
}

// a finger's drag right along a row, in steps; `release` false holds it there
async function swipeRight(row: Locator, dx: number, release = true) {
  await row.evaluate(
    (li, a) => {
      // the finger lands on the row's title, inside what listens for the drag
      const el = li.querySelector('[data-open]') ?? li;
      const r = li.getBoundingClientRect();
      const y = r.top + r.height / 2;
      const fire = (type: string, x: number) => {
        el.dispatchEvent(
          new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y }),
        );
      };
      fire('pointerdown', r.left + 30);
      for (let i = 1; i <= 8; i++) fire('pointermove', r.left + 30 + (a.dx * i) / 8);
      if (a.release) fire('pointerup', r.left + 30 + a.dx);
    },
    { dx, release },
  );
}

const shots = process.env.SHOTS;
// a sheet done moving, for a picture of it or a click in it (a tall phone sheet's drag follows its scroll, never done)
const settledIn = (dialog: Locator) =>
  dialog.evaluate((el) =>
    Promise.all(
      el
        .getAnimations({ subtree: true })
        .filter((a) => a.timeline === document.timeline)
        // one cancelled for another (its finished rejects) is done moving too
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
const settledSheet = (page: Page) => settledIn(sheet(page));
const todoRow = (page: Page, title: string) =>
  page.locator('li[data-card]').filter({ has: page.getByRole('button', { name: title, exact: true }) });
const TODO_SECTIONS = /^(Needs you|In progress|To do|Backlog|Done)$/;

for (const width of [390, 320])
  test(`a phone at ${width}: To do first, Needs you pinned, a ring for each state, a swipe hands an issue to the agent @phone`, async ({
    page,
  }, info) => {
    const errors = await fresh(page);
    await withStates(page);
    await page.setViewportSize({ width, height: 844 });
    await open(page);
    const shot = async (name: string) => {
      if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_todo-${width}_${name}.png` });
    };
    const needs = page.getByRole('list', { name: 'Needs you' });
    await expect(needs).toBeVisible();
    const names = await page.getByRole('region').evaluateAll((all) => all.map((s) => s.getAttribute('aria-label') ?? ''));
    expect(names.filter((n) => TODO_SECTIONS.test(n))).toEqual(['Needs you', 'In progress', 'To do', 'Backlog', 'Done']);
    await expect(needs).toContainText('Needs you · approve the plan');
    await expect(needs).toContainText('Needs you · OK the merge · PR #42');
    await expect(needs).toContainText('Needs you · say Start');
    await expect(needs).toContainText('Failed · The tests failed on Safari');
    await expect(page.getByRole('list', { name: 'In progress' })).toContainText('Checking 4 places · 6 people');
    await expect(page.getByRole('list', { name: 'Done' })).toContainText('Merged · PR #41');
    await expect(page.getByRole('list', { name: 'To do' })).toContainText(/By \w+ · ENG-\d+/);
    // Backlog starts folded
    await expect(page.getByRole('list', { name: 'Backlog' })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    expect((await todoRow(page, 'Passkey: recovery codes').boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await shot('list');

    await page.getByRole('button', { name: /^Backlog/ }).click();
    await expect(page.getByRole('list', { name: 'Backlog' })).toContainText('Search issues by their Linear key');
    await page.getByRole('button', { name: /^Done/ }).click();
    await expect(page.getByRole('list', { name: 'Done' })).toHaveCount(0);
    await page.getByRole('button', { name: /^Done/ }).scrollIntoViewIfNeeded();
    await shot('backlog-open-done-folded');

    // held part way the Agent action shows under the row; let go past its reach and the row is the agent's
    const row = todoRow(page, 'Search issues by their Linear key');
    await row.scrollIntoViewIfNeeded();
    await swipeRight(row, 150, false);
    await shot('swipe');
    await swipeRight(row, 150);
    await expect(page.getByText('Changed 1 issue.').first()).toBeVisible();
    // out of Backlog into Ready on the agent: the seed's pipeline asks its owner to start it
    await expect(needs).toContainText('Search issues by their Linear key');

    // a tap opens the issue with its thread
    await page.getByRole('button', { name: 'Rate-limit the public API', exact: true }).click();
    await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Rate-limit the public API');
    await settledSheet(page);
    await shot('detail');
    expect(errors).toEqual([]);
  });

// a real finger's drag right along a row: touches through the browser's own input, so touch-action and the pointer
// events it makes from them are what a phone's are (Chromium's; Playwright gives WebKit no touch moves)
async function touchSwipeRight(page: Page, row: Locator, dx: number) {
  const box = await row.boundingBox();
  if (!box) throw new Error('the row is not on screen');
  const cdp = await page.context().newCDPSession(page);
  const y = box.y + box.height / 2;
  const at = (x: number) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(box.x + 30) });
  for (let i = 1; i <= 10; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(box.x + 30 + (dx * i) / 10) });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

test('a phone’s swipe on a Needs-you row brings up its ask; the answer is a tap there, never the swipe @phone', async ({
  page,
  browserName,
}, info) => {
  test.skip(browserName !== 'chromium', 'touch moves need Chromium');
  const errors = await fresh(page);
  await withStates(page);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await open(page);
    const needs = page.getByRole('list', { name: 'Needs you' });
    const row = needs.locator('li[data-card]').filter({ hasText: 'Needs you · say Start' }).first();
    const title = (await row.locator('[data-open]').textContent()) ?? '';
    await touchSwipeRight(page, row, 200);
    const ask = page.getByRole('dialog', { name: title });
    await expect(ask).toBeVisible();
    await expect(ask).toContainText('Needs you · Start it?');
    await expect(ask.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
    // the swipe decided nothing: the row still waits on them
    await expect(needs).toContainText(title);
    await settledSheet(page);
    if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_todo-${width}_answer.png` });
    if (width === 320) {
      await ask.getByRole('button', { name: 'Not now', exact: true }).tap();
      await expect(page.getByText('Moved to Backlog.').first()).toBeVisible();
      await expect(ask).toBeHidden();
      // it asks nothing any more (the test's agent is unreachable, so a failed call may still keep it under Needs you)
      await expect(page.locator('li[data-card]').filter({ hasText: title })).not.toContainText('say Start');
    } else await page.keyboard.press('Escape');
  }
  expect(errors).toEqual([]);
});

test('a phone with nothing for them: To do says so and offers a new issue @phone', async ({ page }, info) => {
  const errors = await fresh(page);
  await withStates(page, (title) => title.startsWith('Sign in'));
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await open(page);
    await expect(page.getByText('Nothing to do', { exact: true })).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_todo-${width}_empty.png` });
  }
  expect(errors).toEqual([]);
});

for (const width of [390, 320])
  test(`a phone at ${width}: New issue takes the first tap while the Filter sheet still slides away @phone @one-theme`, async ({
    page,
  }) => {
    const errors = await fresh(page);
    await page.setViewportSize({ width, height: 844 });
    await open(page, 'list');
    await page
      .getByRole('button', { name: /^Filter/ })
      .first()
      .tap();
    const filter = page.getByRole('dialog', { name: 'Filter and display' });
    await expect(filter).toBeVisible();
    await settledIn(filter);
    // a tap on the page above the sheet closes it; + is tapped at once, as a finger would, without waiting for it
    const box = await filter.boundingBox();
    if (!box) throw new Error('the filter sheet is not on screen');
    const top = box.y;
    await page.touchscreen.tap(width / 2, top / 2);
    expect(await filter.count()).toBe(1); // still leaving
    await page.getByRole('button', { name: 'New issue', exact: true }).first().tap({ force: true });
    await expect(page.getByRole('dialog', { name: 'New issue' })).toBeVisible();
    expect(errors).toEqual([]);
  });

test('To do on a desktop: one readable column, its Agent button hands an issue over, a new issue goes to the agent in a tap', async ({
  page,
}, info) => {
  const errors = await fresh(page);
  await withStates(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await open(page, 'todo');
  await expect(page.getByRole('list', { name: 'Needs you' })).toBeVisible();
  expect((await page.getByRole('region', { name: 'Needs you' }).boundingBox())?.width).toBeLessThanOrEqual(760);
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_todo-1440_list.png` });

  await page.getByRole('button', { name: 'Hand “Passkey: recovery codes” to admin' }).click();
  await expect(page.getByText('Changed 1 issue.').first()).toBeVisible();

  await page.getByRole('button', { name: 'Rate-limit the public API', exact: true }).click();
  await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Rate-limit the public API');
  await settledSheet(page);
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_todo-1440_detail.png` });
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);

  await page.getByRole('button', { name: 'New issue', exact: true }).first().click();
  const form = page.getByRole('dialog', { name: 'New issue' });
  await form.getByRole('textbox', { name: 'Issue title' }).fill('Draft the release notes');
  await form.getByRole('button', { name: 'Hand to admin' }).click();
  await expect(form.getByRole('button', { name: /^Status: Ready/ })).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_todo-1440_create.png` });
  await form.getByRole('button', { name: 'Create issue' }).click();
  await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Draft the release notes');
  expect(errors).toEqual([]);
});

// The throwaway Docket's import job, moved as the real one would go (apps/docket/test/instance.ts).
async function importGoes(page: Page, state: string, more: Record<string, unknown> = {}) {
  const base = test.info().project.use.baseURL ?? '';
  expect((await page.request.post(`${docketOf(base)}/test/import`, { data: { state, ...more } })).ok()).toBe(true);
}

// A Linear team onto a new board from the empty Docket: the key (refused, then taken), the team, the board, the
// import's progress, and the board it lands on.
async function importWalk(page: Page, width: number, phone: boolean) {
  const name = test.info().project.name;
  const shot = async (what: string) => {
    if (shots) await page.screenshot({ path: `${shots}/${name}_import-${width}_${what}.png` });
  };
  const errors = await fresh(page, true);
  await page.setViewportSize({ width, height: phone ? 844 : 1000 });
  await page.goto('/docket');
  await expect(page.getByRole('region', { name: 'No boards yet' })).toBeVisible();
  const start = page.getByRole('button', { name: 'Import from Linear' });
  await expect(start).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await shot('0-empty');

  if (phone) {
    // by way of the new board dialog, as when boards already exist
    await page.getByRole('button', { name: 'New team board' }).click();
    const made = page.getByRole('dialog', { name: 'New board' });
    await expect(made.getByRole('button', { name: 'Import from Linear instead' })).toBeInViewport();
    await settledSheet(page);
    await shot('0-new-board');
    await made.getByRole('button', { name: 'Import from Linear instead' }).click();
  } else await start.click();
  const form = page.getByRole('dialog', { name: 'Import from Linear' });
  const key = form.getByRole('textbox', { name: 'Linear API key' });
  await expect(key).toBeVisible();
  await expect(form.getByRole('link', { name: /Make a key in Linear’s settings/ })).toHaveAttribute(
    'href',
    'https://linear.app/settings/account/security',
  );
  await settledSheet(page);
  await shot('1-key');
  if (phone) {
    const height = 844;
    await key.focus();
    await keyboardUp(page, height - KEYBOARD);
    const go = form.getByRole('button', { name: 'Continue' });
    // the step's button rides the keyboard
    await expect.poll(() => bottomOf(go)).toBeLessThanOrEqual(height - KEYBOARD + 0.5);
    expect(await key.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    await shot('1-key-keyboard');
    await keyboardUp(page, height);
  }
  await key.fill('lin_api_wrong');
  await form.getByRole('button', { name: 'Continue' }).click();
  await expect(form.getByText(/Linear did not accept that key\./)).toBeVisible();
  await shot('1-key-bad');
  await key.fill('lin_api_down');
  await form.getByRole('button', { name: 'Continue' }).click();
  await expect(form.getByText(/Linear is not answering right now\./)).toBeVisible();
  await shot('1-key-down');

  await key.fill('lin_api_test_0123456789');
  await form.getByRole('button', { name: 'Continue' }).click();
  await expect(form.getByRole('radio', { name: /Product/ })).toBeChecked();
  await expect(form.getByText('PROD · 340 issues')).toBeVisible();
  await shot('2-team');
  await form.getByRole('button', { name: 'Continue' }).click();
  await expect(form.getByRole('textbox', { name: 'Board name' })).toHaveValue('Product');
  await shot('3-board');

  await form.getByRole('button', { name: 'Import 340 issues' }).click();
  await expect(form.getByText('Starting the import…')).toBeVisible();
  await importGoes(page, 'active', { done: 120, total: 340 });
  await expect(form.getByText('Importing 120 of 340 issues')).toBeVisible();
  await shot('4-progress');
  await importGoes(page, 'retrying', {
    done: 120,
    total: 340,
    reason: 'Linear is not answering right now. Try again in a few minutes.',
  });
  await expect(form.getByText('Trying again shortly')).toBeVisible();
  await shot('4-retrying');
  await importGoes(page, 'completed', { done: 340, total: 340 });
  await expect(page).toHaveURL(/\/docket\/PROD$/);
  await expect(form).toHaveCount(0);
  await expect(page.getByText('Imported 340 issues.').first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Product/ }).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await shot('5-board');
  expect(errors).toEqual([]);
}

for (const width of [390, 320])
  test(`a phone at ${width}: a Linear team imported onto a new board, from the empty Docket @phone`, async ({ page }) => {
    await importWalk(page, width, true);
  });

test('a desktop: a Linear team imported onto a new board, from the empty Docket', async ({ page }) => {
  await importWalk(page, 1440, false);
});

test('Import from Linear wherever boards are made: the boards menu and the new board dialog', async ({ page }, info) => {
  const errors = await fresh(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await open(page, 'list');
  await page
    .getByRole('button', { name: /^Engineering/ })
    .first()
    .click();
  await expect(page.getByRole('menuitemradio', { name: /Import from Linear/ })).toBeVisible();
  const settled = (l: Locator) =>
    l.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => undefined))));
  await settled(page.getByRole('menu'));
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_import-1440_menu.png` });
  await page.getByRole('menuitemradio', { name: /New team board/ }).click();
  const made = page.getByRole('dialog', { name: 'New board' });
  await expect(made.getByRole('button', { name: 'Import from Linear instead' })).toBeVisible();
  await settled(made);
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_import-1440_new-board.png` });
  await made.getByRole('button', { name: 'Import from Linear instead' }).click();
  await expect(page.getByRole('dialog', { name: 'Import from Linear' })).toBeVisible();
  await expect(page).toHaveURL(/\/docket\/ENG\?import=linear$/);
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/docket\/ENG$/);
  expect(errors).toEqual([]);
});

// What agent admin reports of an issue's run (apps/docket/test/instance.ts), as its pipeline would after reading T3.
async function agentReports(page: Page, issue: string, report: Record<string, unknown>) {
  const base = test.info().project.use.baseURL ?? '';
  expect((await page.request.post(`${docketOf(base)}/test/report`, { data: { issue, ...report } })).ok()).toBe(true);
}

test('relations and links: one added to the issue, then removed @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'list', '/docket/ENG-7');
  const relations = sheet(page).getByRole('region', { name: 'Relations' });
  await relations.getByRole('button', { name: 'Add relation' }).click();
  await page.getByRole('menuitemradio', { name: 'Blocks…' }).click();
  await option(page, 'Search issues by their Linear key').click();
  const blocks = relations.getByRole('listitem').filter({ hasText: 'Search issues by their Linear key' });
  await expect(blocks).toContainText('Blocks');
  await expect(page.getByRole('listbox')).toHaveCount(0); // the picker is gone, so the row takes the click
  await relations.getByRole('button', { name: 'Remove: blocks ENG-8' }).click();
  await expect(blocks).toHaveCount(0);
  await expect(relations.getByRole('button', { name: /^Ready ENG-1 / })).toBeVisible(); // the seed's stays

  await sheet(page).getByRole('button', { name: 'Add link' }).click();
  await sheet(page).getByPlaceholder('https://…').fill('https://example.com/spec/dark-mode');
  await sheet(page).getByRole('button', { name: 'Add', exact: true }).click();
  const links = sheet(page).getByRole('region', { name: 'Links' });
  await expect(links.getByRole('link', { name: /example\.com\/spec\/dark-mode/ })).toHaveAttribute('target', '_blank');
  await page.reload();
  await expect(links.getByRole('link', { name: /example\.com\/spec\/dark-mode/ })).toBeVisible(); // Docket kept it
  await links.getByRole('button', { name: 'Remove link https://example.com/spec/dark-mode' }).click();
  await expect(links.getByRole('link')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a resolved thread folds away, opens and is unresolved; following an issue and leaving it @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'list', '/docket/ENG-1');
  const panel = sheet(page);
  const thread = panel.getByRole('article', { name: 'Comment by Sara' });
  await thread.getByRole('button', { name: 'More for the comment by Sara' }).first().click();
  await page.getByRole('menuitem', { name: 'Resolve thread' }).click();
  const folded = panel.getByRole('article', { name: 'Resolved thread by Sara' });
  await expect(folded).toBeVisible();
  await expect(thread).toHaveCount(0);
  await folded.getByRole('button', { name: /^Resolved thread by Sara: Should the password stay as a fallback\?/ }).click();
  await expect(thread.getByText('Resolved by you')).toBeVisible();
  await thread.getByRole('button', { name: 'Unresolve' }).click();
  await expect(thread.getByText('Resolved by you')).toHaveCount(0);
  await expect(folded).toHaveCount(0);

  // sara's issue, which admin follows since commenting on it: admin stops following it, then follows it again
  await panel.getByRole('button', { name: 'Unsubscribe' }).first().click();
  await expect(page.getByText('You no longer follow it.').first()).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Subscribe', exact: true }).first()).toBeVisible();
  await page.reload();
  await panel.getByRole('button', { name: 'Subscribe', exact: true }).first().click();
  await expect(page.getByText('You follow it.').first()).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Unsubscribe' }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

// The board's settings at its Archived issues page (a phone opens on the list of sections).
async function archivedPage(page: Page, phone: boolean) {
  await page.getByRole('button', { name: 'More', exact: true }).first().click();
  const menu = page.getByRole('menu');
  const item = menu.getByRole('menuitem', { name: 'Board settings' });
  await expect(item).toBeVisible();
  await settledIn(menu); // a tap lands once it is open
  await item.click();
  // by its name: a phone's ⋯ menu is a sheet of its own, and it is still leaving
  const settings = page.getByRole('dialog', { name: 'Engineering settings' });
  await expect(settings).toBeVisible();
  // a phone's sheet rises, then pushes a page: a click scrolled into view while it moves would swipe it shut
  await settledIn(settings);
  if (phone) {
    await settings.getByRole('button', { name: /^Board/ }).click();
    await expect(settings.getByRole('heading', { name: 'Board' })).toBeVisible();
    await settledIn(settings);
  }
  // the row sits at the foot of Board: Playwright's scrolling into view moves the sheet too and swipes it shut (a
  // finger scrolls only the page inside it), so it is reached as a keyboard would
  const row = settings.getByRole('button', { name: /^Archived issues/ });
  await row.evaluate((el) => {
    (el as HTMLElement).focus({ preventScroll: true });
  });
  await page.keyboard.press('Enter');
  await expect(settings.getByRole('heading', { name: 'Archived issues' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(1);
}

test('archive: Undo brings it back at once, and later the board’s Archived issues page @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'list', '/docket/ENG-8');
  await sheet(page).getByRole('button', { name: 'More for ENG-8' }).click();
  await page.getByRole('menuitem', { name: 'Archive' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Archive' }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(card(page, 'Search issues by their Linear key')).toHaveCount(0);
  await expect(page.getByText('Archived ENG-8.').first()).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).first().click();
  await expect(card(page, 'Search issues by their Linear key')).toBeVisible();

  await card(page, 'Search issues by their Linear key').click();
  await sheet(page).getByRole('button', { name: 'More for ENG-8' }).click();
  await page.getByRole('menuitem', { name: 'Archive' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Archive' }).click();
  await expect(card(page, 'Search issues by their Linear key')).toHaveCount(0);
  await expect(sheet(page)).toHaveCount(0); // the board takes clicks once the panel is gone
  await archivedPage(page, false);
  const row = sheet(page).getByText('Search issues by their Linear key');
  await expect(row).toBeVisible();
  await expect(sheet(page).getByText(/^Archived by Admin ·/)).toBeVisible();
  await sheet(page).getByRole('button', { name: 'Unarchive' }).click();
  await expect(page.getByText('Back on the board.').first()).toBeVisible();
  await expect(sheet(page).getByText('Nothing archived')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card(page, 'Search issues by their Linear key')).toBeVisible();
  expect(errors).toEqual([]);
});

test('Stop: Stopping… until the agent saw T3 settle its chat, then Stopped; a chat that would not stop says so @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await open(page, 'list', '/docket/ENG-5');
  const run = sheet(page).getByRole('region', { name: "The agent's run" });
  await run.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(run.getByText('Stopping…')).toBeVisible();
  await expect(run.getByText('Sending T3 the stop…')).toBeVisible();
  await expect(run.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await agentReports(page, 'ENG-5', { stage: 'stopping', halt: { state: 'confirming', why: 'T3 took the stop for the chat' } });
  await expect(run.getByText('Stop sent — waiting for T3 to confirm.')).toBeVisible();
  await expect(run.getByText('Stopping…')).toBeVisible(); // a stop T3 took is not a chat seen stopped
  await agentReports(page, 'ENG-5', {
    stage: 'stopped',
    halt: { state: 'halted', why: "T3 shows the chat's run settled (status interrupted)" },
  });
  await expect(run.getByText('Stopped', { exact: true })).toBeVisible();
  await expect(run.getByText('Stopping…')).toHaveCount(0);
  await expect(run.getByText(/T3 the stop|waiting for T3/)).toHaveCount(0);

  await page.goto('/docket/ENG-4');
  await run.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(run.getByText('Stopping…')).toBeVisible();
  await agentReports(page, 'ENG-4', {
    stage: 'stopping',
    halt: { state: 'stuck', why: 'the chat: runtime_mode_escalation_denied' },
  });
  await expect(run.getByText('Still running in T3 — couldn’t stop it')).toBeVisible();
  await expect(run.getByText('T3 refused: the chat runs in auto mode — stop it in T3 yourself.')).toBeVisible();
  await expect(run.getByText('Stopped', { exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('Members: a role changed, a person removed, and how far the viewer’s own agent may go @one-theme', async ({
  page,
  browser,
}) => {
  const errors = await fresh(page);
  await open(page, 'list');
  await page.getByRole('button', { name: 'More', exact: true }).first().click();
  await page.getByRole('menuitem', { name: 'Board settings' }).click();
  await sheet(page)
    .getByRole('button', { name: /^Members/ })
    .click();
  const members = sheet(page);
  await expect(members.getByRole('heading', { name: 'Members' }).first()).toBeVisible();
  await expect(members.getByText('Admin (you)')).toBeVisible();
  await members.getByRole('button', { name: 'Member', exact: true }).click();
  await page.getByRole('menuitemradio', { name: /^Viewer/ }).click();
  await expect(members.getByRole('button', { name: 'Viewer', exact: true })).toBeVisible();
  const agent = members.getByRole('radiogroup', { name: 'What admin may do here' });
  await expect(agent.getByRole('radio', { name: 'Work' })).toBeChecked();
  await agent.getByRole('radio', { name: 'Read' }).click();
  await expect(agent.getByRole('radio', { name: 'Read' })).toBeChecked();
  await members.getByRole('button', { name: 'More for Sara' }).click();
  await page.getByRole('menuitem', { name: 'Remove Sara' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
  await expect(members.getByText('@sara')).toHaveCount(0);

  // sara no longer finds the board
  const sara = await asSara(browser);
  await sara.page.goto('/docket/ENG');
  await expect(sara.page.getByText('No board ENG for you')).toBeVisible();
  await sara.context.close();
  expect(errors).toEqual([]);
});

// The new Stopping… and the Archived issues page as people see them, for the eye (SHOTS saves the pictures).
async function gapsWalk(page: Page, width: number, phone: boolean) {
  const name = test.info().project.name;
  const shot = async (what: string) => {
    if (shots) await page.screenshot({ path: `${shots}/${name}_gaps-${width}_${what}.png` });
  };
  const errors = await fresh(page);
  await page.setViewportSize({ width, height: phone ? 844 : 1000 });
  await open(page, 'list', '/docket/ENG-5');
  const run = sheet(page).getByRole('region', { name: "The agent's run" });
  await run.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(run.getByText('Stopping…')).toBeVisible();
  await run.scrollIntoViewIfNeeded();
  await shot('1-stopping');
  await agentReports(page, 'ENG-5', { stage: 'stopping', halt: { state: 'stuck', why: 'T3 did not answer in time' } });
  await expect(run.getByText('Still running in T3 — couldn’t stop it')).toBeVisible();
  await shot('2-stuck');
  await page.goto('/docket/ENG-4');
  await run.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(run.getByText('Stopping…')).toBeVisible();
  await agentReports(page, 'ENG-4', { stage: 'stopping', halt: { state: 'confirming', why: '' } });
  await agentReports(page, 'ENG-4', { stage: 'stopped', halt: { state: 'halted', why: 'settled' } });
  await expect(run.getByText('Stopped', { exact: true })).toBeVisible();
  await run.scrollIntoViewIfNeeded();
  await shot('3-stopped');
  await sheet(page).getByRole('button', { name: 'More for ENG-4' }).click();
  await page.getByRole('menuitem', { name: 'Archive' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Archive' }).click();
  const toasts = page.getByRole('region', { name: 'Notifications' });
  await expect(toasts.getByText('Archived ENG-4.')).toBeVisible();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await settledIn(toasts);
  await shot('4-archived-undo');
  await expect(toasts.getByText('Archived ENG-4.')).toHaveCount(0, { timeout: 15_000 }); // its Undo is over
  await archivedPage(page, phone);
  await expect(sheet(page).getByRole('button', { name: 'Unarchive' })).toBeVisible();
  await settledSheet(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await shot('5-archived-page');
  await sheet(page).getByRole('button', { name: 'Unarchive' }).click();
  await expect(sheet(page).getByText('Nothing archived')).toBeVisible();
  await settledSheet(page);
  await shot('6-archived-empty');
  expect(errors).toEqual([]);
}

for (const width of [390, 320])
  test(`a phone at ${width}: Stopping…, Stopped, and the Archived issues page @phone`, async ({ page }) => {
    await gapsWalk(page, width, true);
  });

test('a desktop: Stopping…, Stopped, and the Archived issues page', async ({ page }) => {
  await gapsWalk(page, 1440, false);
});
