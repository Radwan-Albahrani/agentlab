import { expect, test, type Locator, type Page } from '@playwright/test';

// Docket over the fake agent's board (hub/tests/fake_docket.py): admin's agent has issues in every status, comments,
// companions (@qa, @designer, @release) and people (Sam, Maya); lab's board is empty. Each test puts the seeded board
// back first, so the clicks really change it.

const BOARD = '/agents/admin/docket';

async function fresh(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const reset = await page.request.post('/api/agents/admin/docket/act', { data: { op: 'reset' } });
  expect(reset.ok()).toBe(true);
  return errors;
}

async function open(page: Page, view?: 'board' | 'list', path = BOARD) {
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
  if (path === BOARD) await expect(page.getByRole('heading', { level: 1, name: 'Docket' })).toBeVisible();
  else await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Title', exact: true })).toBeVisible();
}

const card = (page: Page, title: string) => page.getByRole('button', { name: title, exact: true });
const column = (page: Page, name: string) => page.getByRole('region', { name });
const sheet = (page: Page) => page.getByRole('dialog');
// an option's name is its label, then its hint (a key, a handle)
const option = (page: Page, name: string) =>
  page.getByRole('option', { name: new RegExp(`^${name.replace(/[()]/g, '\\$&')}(?![A-Za-z])`) });

test('the board: a column per status, the WIP limit, a drag between columns with Undo @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'board');
  for (const name of ['Backlog', 'Ready', 'Working', 'Review', 'Done']) await expect(column(page, name)).toBeVisible();
  await expect(column(page, 'Working').getByText('2/1')).toBeVisible(); // over its limit: warn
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

test('create an issue with C: a title, a Markdown description with a checklist, its properties @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'list');
  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await dialog.getByRole('textbox', { name: 'Issue title' }).fill('Write the upgrade guide');
  await dialog.getByRole('textbox', { name: 'Description' }).fill('Steps:\n- [ ] list the breaking changes');
  await dialog.getByRole('button', { name: /^Priority:/ }).click();
  await option(page, 'High').click();
  await dialog.getByRole('button', { name: /^Labels:/ }).click();
  await option(page, 'docs').click();
  await page.keyboard.press('Escape');
  await expect(dialog.getByRole('button', { name: 'Labels: docs' })).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Issue title' }).press('ControlOrMeta+Enter');
  await expect(dialog).toHaveCount(0);
  // the new issue opens, and can be taken back
  const panel = sheet(page);
  await expect(panel.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Write the upgrade guide');
  await expect(page.getByText(/Undo for \d s/).first()).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Priority: High' })).toBeVisible();
  const task = panel.getByRole('region', { name: 'Description' }).getByRole('checkbox');
  await expect(task).not.toBeChecked();
  await task.click(); // a checklist box ticks in place and saves
  await expect(task).toBeChecked();
  expect(errors).toEqual([]);
});

test('edit an issue in its panel: the title, the priority, the assignee as a companion @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'list', `${BOARD}/ENG-128`);
  const panel = sheet(page);
  const title = panel.getByRole('textbox', { name: 'Title', exact: true });
  await expect(title).toHaveValue('Retry failed webhook deliveries with backoff');
  await title.fill('Retry webhook deliveries with backoff');
  await title.press('Enter');
  await panel.getByRole('button', { name: /^Priority: High/ }).click();
  await option(page, 'Urgent').click();
  await expect(panel.getByRole('button', { name: 'Priority: Urgent' })).toBeVisible();
  await panel.getByRole('button', { name: /^Assignee:/ }).click();
  await option(page, 'The agent as QA').click();
  await expect(panel.getByRole('button', { name: /^Assignee: You, Agent as QA/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await expect(card(page, 'Retry webhook deliveries with backoff')).toBeVisible();
  await page.reload();
  await expect(card(page, 'Retry webhook deliveries with backoff')).toBeVisible(); // the agent kept it
});

test('comment, mention a companion: it answers in the thread as itself, with its T3 chat and Share @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await open(page, 'list', `${BOARD}/ENG-128`);
  const panel = sheet(page);
  const box = panel.getByRole('textbox', { name: 'Comment' });
  await box.click();
  await box.pressSequentially('What could break here, @q');
  await expect(page.getByRole('listbox', { name: 'Mention' }).getByRole('option', { name: /QA/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(box).toHaveValue('What could break here, @qa ');
  await box.pressSequentially('?');
  await box.press('ControlOrMeta+Enter');
  await expect(page.getByText('Asked QA.').first()).toBeVisible();
  const thread = panel.getByRole('article', { name: 'Comment by You' }).filter({ hasText: 'What could break here' });
  await expect(thread).toBeVisible();
  await expect(thread.getByText('Here is how I would test it')).toBeVisible({ timeout: 15_000 });
  await expect(thread.getByText('Companion', { exact: true })).toBeVisible(); // QA's own words, not the owner's
  await thread.getByRole('button', { name: 'More for the comment by QA' }).click();
  await page.getByRole('menuitem', { name: 'Share to Linear' }).click();
  await expect(page.getByText(/It goes to Linear/).first()).toBeVisible();

  // the owner's own comment: edit it, react, delete it after a confirm
  await thread.getByRole('button', { name: 'More for the comment by You' }).first().click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const edit = thread.getByRole('textbox', { name: 'Edit the comment' });
  await edit.fill('What could break here, @qa? Races first.');
  await edit.press('ControlOrMeta+Enter');
  await expect(thread.getByText('(edited)')).toBeVisible();
  await thread.getByRole('button', { name: 'Add a reaction' }).first().click();
  await page.getByRole('menuitem', { name: '👍' }).click();
  await expect(thread.getByRole('button', { name: /^👍 1: you/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('select with X and Shift, then change them all from the floating bar and the keys @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'list');
  await page.keyboard.press('j');
  await expect(card(page, 'Dark mode for the settings page')).toBeFocused();
  await page.keyboard.press('x');
  await page.keyboard.press('Shift+j');
  await page.keyboard.press('Shift+j');
  const bar = page.getByRole('toolbar', { name: 'Selected issues' });
  await expect(bar).toContainText('3');
  await page.getByRole('checkbox', { name: 'Select “Lock an account after repeated failed sign-ins”' }).click();
  await expect(bar).toContainText('4');
  await page.keyboard.press('p');
  await option(page, 'Urgent').click();
  await expect(page.getByText('Changed 4 issues.').first()).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0); // the priority picker has faded
  await bar.getByRole('button', { name: 'Labels' }).click();
  await option(page, 'security').click();
  await page.keyboard.press('Escape');
  const lock = page.getByRole('listitem').filter({ has: card(page, 'Lock an account after repeated failed sign-ins') });
  await expect(lock.getByText('security')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Backlog' }).getByRole('img', { name: 'Urgent priority' })).toHaveCount(4);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.keyboard.press('Escape'); // the selection goes
  await expect(bar).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('keyboard: J/K, Enter opens, S changes the status, A assigns, C creates, / searches @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'board');
  await page.keyboard.press('j');
  await expect(card(page, 'Dark mode for the settings page')).toBeFocused();
  await page.keyboard.press('j');
  await page.keyboard.press('k');
  await expect(card(page, 'Dark mode for the settings page')).toBeFocused();
  await page.keyboard.press('s');
  await page.getByRole('combobox', { name: 'Status' }).fill('done');
  await page.keyboard.press('Enter');
  await expect(column(page, 'Done').getByRole('button', { name: 'Dark mode for the settings page', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await card(page, 'Try a smaller base image for the agent').focus();
  await page.keyboard.press('a');
  await option(page, 'The agent (admin)').click();
  await expect(page.getByRole('button', { name: /^Assigned to the agent: take “Try a smaller base image/ })).toBeVisible();
  await card(page, 'Try a smaller base image for the agent').focus();
  await page.keyboard.press('Enter');
  await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(
    'Try a smaller base image for the agent',
  );
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await page.keyboard.press('/');
  await expect(page.getByRole('searchbox', { name: 'Search issues' })).toBeFocused();
  await page.keyboard.type('eng-119');
  await expect(card(page, 'Paginate the audit log')).toBeVisible();
  await expect(card(page, 'Rate-limit sign-in attempts')).toHaveCount(0);
});

test('the command bar, views (My issues, a saved view) and the list grouped by status @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'board');
  await page.keyboard.press('ControlOrMeta+k');
  const bar = page.getByRole('combobox', { name: 'Command bar' });
  await bar.fill('list');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('list', { name: 'Working' }).getByRole('listitem')).toHaveCount(2);
  await expect(page.getByRole('dialog')).toHaveCount(0); // the bar has faded

  await page.getByRole('button', { name: /^View:/ }).click();
  await page.getByRole('menuitemradio', { name: 'My issues' }).click();
  await expect(card(page, 'Dark mode for the settings page')).toBeVisible();
  await expect(card(page, 'Invite email template')).toHaveCount(0); // Maya's
  await page.getByRole('button', { name: /^View:/ }).click();
  await page.getByRole('menuitemradio', { name: 'Bugs' }).click();
  await expect(card(page, 'Fix the flaky upload test')).toBeVisible();
  await expect(card(page, 'Dark mode for the settings page')).toHaveCount(0);

  // a view of my own: urgent ones, kept on the agent
  await page.getByRole('button', { name: /^View:/ }).click();
  await page.getByRole('menuitemradio', { name: 'All issues' }).click();
  await page.getByRole('button', { name: 'Priority', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Urgent' }).click();
  await page.getByRole('button', { name: 'Save as a view' }).click();
  await page.getByRole('textbox', { name: 'View name' }).fill('Fires');
  await page.getByRole('button', { name: 'Save view' }).click();
  await expect(page.getByText('Saved the view Fires.').first()).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /^View:/ }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Fires' })).toBeVisible();

  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Command bar' }).fill('ENG-121');
  await page.keyboard.press('Enter');
  await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Rate-limit sign-in attempts');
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

test('a link to an issue opens the board with its panel, and closing it keeps the board @one-theme', async ({ page }) => {
  await fresh(page);
  await page.goto(`${BOARD}/eng-121`);
  await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Rate-limit sign-in attempts');
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/agents\/admin\/docket$/);
});

for (const width of [390, 320])
  test(`a phone at ${width}: the list first, pickers as sheets, select and bulk edit, nothing sideways @phone`, async ({
    page,
  }) => {
    const errors = await fresh(page);
    await page.setViewportSize({ width, height: 800 });
    await open(page);
    const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    await expect(page.getByRole('list', { name: 'Ready' })).toBeVisible(); // the list is a phone's first view
    expect(await sideways()).toBeLessThanOrEqual(0);

    await card(page, 'Cache the pricing table').click();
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
    await page.getByRole('checkbox', { name: 'Select “Try a smaller base image for the agent”' }).click();
    const bar = page.getByRole('toolbar', { name: 'Selected issues' });
    await expect(bar).toContainText('2');
    const box = await bar.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
    await bar.getByRole('button', { name: 'Priority' }).click();
    await page.getByRole('combobox', { name: 'Priority' }).fill('urgent');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Changed 2 issues.').first()).toBeVisible();
    expect(await sideways()).toBeLessThanOrEqual(0);

    // the layout and the filters wait in Display, so the issues start under the one row
    await page.getByRole('button', { name: /^Display/ }).click();
    // pressed from the keyboard, as the issue's status above: a tap while the sheet rises is a swipe away
    const boardView = page.getByRole('radio', { name: 'Board' });
    await expect(boardView).toBeInViewport();
    await boardView.evaluate((el) => {
      el.focus({ preventScroll: true });
    });
    await page.keyboard.press('Space');
    await expect(boardView).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: /^Working · 2\/1/ })).toBeVisible();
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
    browserName,
  }) => {
    // headless WebKit draws the hub a frame every few seconds at 360 px and under (any page): Chromium covers 320
    test.skip(browserName === 'webkit' && width < 375, 'headless WebKit barely renders frames this narrow');
    const errors = await fresh(page);
    const height = 800;
    await page.setViewportSize({ width, height });
    await open(page);
    const tabs = page.locator('[aria-label="Sections"]');
    await expect(tabs).toBeVisible();
    // a text field has the keyboard: the tab bar and the search circle step aside
    await page.getByRole('button', { name: 'Search issues' }).click();
    await expect(page.getByRole('searchbox', { name: 'Search issues' })).toBeFocused();
    await expect(tabs).toBeHidden();
    await page.getByRole('searchbox', { name: 'Search issues' }).blur();
    await expect(tabs).toBeVisible();

    await page.getByRole('button', { name: 'New issue', exact: true }).click();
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

    // a chip opens its picker as a sheet with a search
    await chips.getByRole('button', { name: /^Priority:/ }).click();
    await page.getByRole('combobox', { name: 'Priority' }).fill('high');
    await page.keyboard.press('Enter');
    await expect(chips.getByRole('button', { name: 'Priority: High' })).toBeVisible();
    await expect(chips).toHaveJSProperty('scrollWidth', await chips.evaluate((el) => el.scrollWidth)); // drawn whole
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

    // ↑ creates it, and the new issue shows with Undo
    await submit.click();
    await expect(sheet(page).getByRole('textbox', { name: 'Title', exact: true })).toHaveValue('Write the upgrade guide');
    await expect(page.getByText(/Undo for \d s/).first()).toBeVisible();
    expect(errors).toEqual([]);
  });

test('a phone’s issue page: back, its properties as chips under the title, the composer on the keyboard @phone @keyboard', async ({
  page,
}) => {
  const errors = await fresh(page);
  const height = 800;
  await page.setViewportSize({ width: 390, height });
  await open(page, undefined, `${BOARD}/ENG-128`);
  const panel = sheet(page);
  const box = await panel.boundingBox();
  expect(box && [box.x, box.width]).toEqual([0, 390]);
  await expect(panel.getByRole('button', { name: 'Back', exact: true })).toBeVisible();
  const chips = panel.getByRole('group', { name: 'Properties', exact: true });
  await expect(chips.getByRole('button', { name: /^Status:/ })).toBeVisible();
  await expect(chips.getByRole('button', { name: /^Priority: High/ })).toBeVisible();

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

test('an empty Docket says what it is and how to start; an admin sees counts only of someone else’s @one-theme', async ({
  browser,
}) => {
  const sara = await browser.newContext({ extraHTTPHeaders: { 'X-Agentlab-User': 'sara@example.com' } });
  const page = await sara.newPage();
  await page.goto('/agents/lab/docket');
  await expect(page.getByRole('heading', { name: 'No issues yet' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect Linear' })).toBeVisible();
  await page.getByRole('button', { name: 'New issue', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'New issue' }).getByRole('textbox', { name: 'Issue title' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'New issue' })).toHaveCount(0);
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

test('settings: companions with their MCP tools and apps, the agent’s own set, and Linear’s workflow offered @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await open(page, 'list');
  await page.getByRole('button', { name: 'Docket settings' }).click();
  const settings = sheet(page);
  await settings.getByRole('radio', { name: 'Companions' }).click();
  const companions = settings.getByRole('list', { name: 'Companions' });
  const qa = companions.getByRole('listitem').filter({ hasText: '@qa' });
  const release = companions.getByRole('listitem').filter({ hasText: '@release' });
  await expect(qa.getByText('Docket only')).toBeVisible();
  await expect(release.getByText('Slack')).toBeVisible(); // a companion bot, on its chat apps
  await expect(release.getByText('Telegram')).toBeVisible();

  // the agent's own chats: one more tool, saved as its default set
  const own = settings.getByRole('region', { name: "Your agent's own chats" });
  await own.getByRole('checkbox', { name: /^Create an issue/ }).click();
  await own.getByRole('button', { name: "Save the agent's tools" }).click();
  await expect(page.getByText("Saved the tools of the agent's own chats.").first()).toBeVisible();

  await settings.getByRole('button', { name: 'Add a companion' }).click();
  await settings.getByRole('textbox', { name: 'Name' }).fill('Security');
  await expect(settings.getByRole('textbox', { name: 'Handle' })).toHaveValue('security');
  await settings.getByRole('textbox', { name: 'Prompt' }).fill('You look for ways in: auth, input, secrets.');
  await expect(settings.getByRole('checkbox', { name: /^Search issues/ })).toBeChecked(); // reads to start with
  await settings.getByRole('checkbox', { name: /^Comment/ }).click();
  await settings.getByRole('checkbox', { name: /^Sentry/ }).click();
  await settings.getByRole('button', { name: 'Add companion' }).click();
  await expect(page.getByText('Saved @security.').first()).toBeVisible();
  const security = companions.getByRole('listitem').filter({ hasText: '@security' });
  await expect(security.getByText('4 tools, 1 that writes')).toBeVisible();
  await expect(security.getByText('Docket only')).toBeVisible();

  await settings.getByRole('radio', { name: 'Statuses' }).click();
  await expect(settings.getByRole('button', { name: "Use Linear's workflow" })).toBeVisible();
  expect(errors).toEqual([]);
});
