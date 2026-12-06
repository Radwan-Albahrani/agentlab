import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';

// Only reads, a logs request and display settings may reach the server; intercept anything else.

const SCREENS = [
  '/',
  '/status',
  '/agents',
  '/companions',
  '/system',
  '/agents/admin',
  '/agents/admin/accounts',
  '/agents/sara/onboarding',
  '/agents/admin/scout',
  '/agents/admin/scout#cases',
  '/agents/admin/scout#settings',
  '/agents/admin/scout/settings/channels',
  '/agents/admin/scout/pulls',
  '/agents/admin/scout/settings/diagnostics',
  '/agents/admin/scout/settings/routing',
  '/agents/admin/scout/settings/instructions',
  '/agents/sara/helper',
  '/agents/sara/helper/settings/channels',
  '/services',
  '/config',
  '/config/agentlab-core',
  '/storage',
  '/cleanup',
  '/secrets',
  '/notifications',
  '/display',
  '/manage',
];
const MUTATIONS =
  /\/api\/(services\/restart|config\/deploy|storage\/|cleanup\/|secrets\/(save|create|delete|restore)|companions\/[\w-]+\/(restart|remove|settings|ask|decide|undo|change|poll|pulls|review|secret|home|pause|connect|disconnect|test|whatsapp-link|whatsapp-allow|whatsapp-deny|notice|rule|rule-delete|rule-move|instructions|feature)$|channels(\/[\w-]+\/(secret|pause|resume|restart|whatsapp-link|remove|attach|detach|move|label))?$|notify\/|agents\/[\w-]+\/(pair|onboarding\/finish|devices\/revoke)|agents\/[\w-]+\/accounts\/(act|env\/))/;
const shots = process.env.SHOTS;

async function guard(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !m.text().includes('fonts.g') && errors.push(m.text()));
  // a read on the same path (GET .../instructions) goes through
  await page.route(MUTATIONS, (route) =>
    route.request().method() === 'GET' ? route.continue() : route.fulfill({ json: { ok: true, message: '(test) not sent' } }),
  );
  return errors;
}

async function settled(page: Page) {
  // the page's loading skeleton, not a button busy with its own action (UI SDK marks those aria-busy too)
  // a tab kept hidden while it loaded sleeps on its skeleton (ui/Tabs): only what shows counts
  await expect(page.locator('[aria-busy="true"][aria-label="Loading"]:visible')).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByText('Could not load this')).toHaveCount(0);
}

async function openSearch(page: Page) {
  // the shortcut listener attaches after the shell's first render, which a loaded machine can delay
  const field = page.getByRole('combobox', { name: 'Search' });
  await expect(async () => {
    if (!(await field.evaluate((el) => el === document.activeElement))) await page.keyboard.press('Control+KeyK');
    await expect(field).toBeFocused({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  return field;
}

const shotName = (info: TestInfo, path: string) => `${shots}/${info.project.name}${path.replace(/\//g, '_') || '_'}.png`;
const dialog = (page: Page) => page.getByRole('dialog');

test('every screen loads without errors', async ({ page }, info) => {
  test.slow(); // every screen, on a loaded machine
  const errors = await guard(page);
  for (const path of SCREENS) {
    await page.goto(path);
    await settled(page);
    await expect(page.locator('h1'), path).toHaveCount(1); // one page heading, from ui/page (or the companion's card)
    await expect(page.locator('h1'), path).toBeVisible();
    await expect(page.getByText("There's nothing here"), path).toHaveCount(0);
    if (shots) await page.screenshot({ path: shotName(info, path), fullPage: true });
  }
  expect(errors).toEqual([]);
});

test('no button in the page links to the page it is on @one-theme', async ({ page }) => {
  test.slow(); // every screen, on a loaded machine
  await guard(page);
  for (const path of SCREENS) {
    await page.goto(path);
    await settled(page);
    await expect(page.locator(`main a[href="${path}"]`), path).toHaveCount(0);
  }
});

test('an agent card offers the live browser view, enabled only while a browser is open @one-theme', async ({ page }) => {
  await guard(page);
  for (const path of ['/agents', '/agents/admin']) {
    await page.goto(path);
    await settled(page);
    const browser = page
      .locator('main')
      .getByRole('link', { name: 'Browser' })
      .or(page.locator('main').getByRole('button', { name: 'Browser' }));
    await expect(browser.first(), path).toBeVisible();
    const link = page.locator('main').getByRole('link', { name: 'Browser' }).first();
    await expect(page.locator('main').getByRole('link', { name: 'Files' }).first()).toHaveAttribute(
      'href',
      /\/_agentlab\/view\/admin\?next=\/_agentlab\/files\//,
    );
    await ((await link.count())
      ? expect(link).toHaveAttribute('href', /\/_agentlab\/view\/admin\?next=\/_agentlab\/accounts\/browser/)
      : expect(page.locator('main').getByRole('button', { name: 'Browser' }).first()).toBeDisabled());
  }
});

test('tell the companion: pick a channel by typing, write, send (intercepted)', async ({ page }) => {
  await guard(page);
  let sent: Record<string, unknown> | null = null;
  await page.route(/\/api\/companions\/scout\/ask/, (route) => {
    sent = route.request().postDataJSON() as Record<string, unknown>;
    return route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  await page.goto('/agents/admin/scout');
  await settled(page);
  const box = page.getByPlaceholder(/make a poll/);
  await expect(box).toBeVisible();
  const picker = page.getByRole('combobox', { name: 'Channel' });
  await picker.fill('gen');
  // typing narrows the list: only matching channels stay (a picker once showed everyone whatever was typed)
  await expect(page.getByRole('option')).toHaveCount(1);
  await page.getByRole('option', { name: /#general/ }).click();
  await expect(picker).toHaveValue('#general');
  await box.fill('Make a poll: pizza or sushi, ends at 2pm');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => sent).toMatchObject({ text: 'Make a poll: pizza or sushi, ends at 2pm', review: true });
  expect((sent as Record<string, unknown> | null)?.channel).toMatch(/^C/);
  const toast = page.getByRole('region', { name: 'Notifications' }).getByRole('listitem').filter({ hasText: '(test) not sent' });
  await expect(toast).toBeVisible();
  const at = await toast.boundingBox();
  const view = page.viewportSize();
  // at the top, centred: where no bar (Safari's own on a phone) covers it
  expect(at?.y).toBeLessThan(40);
  expect(at && view && Math.abs(at.x + at.width / 2 - view.width / 2)).toBeLessThan(4);
  await toast.getByRole('button', { name: 'Dismiss' }).click();
  await expect(toast).toHaveCount(0);
});

test('cases: every message with its state, your private exchange, and what waits on you @one-theme', async ({ page }, info) => {
  await guard(page);
  await page.goto('/agents/admin/scout#cases');
  await settled(page);
  const cases = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Cases' }) });
  // it opens on what needs you: both of Sara's cases wait on an approval
  await expect(cases.getByRole('combobox', { name: 'Show' })).toContainText('Needs you');
  // each case reads by what it is about, with who asked under it
  await expect(cases.getByText('Summarise the incident thread', { exact: true })).toBeVisible();
  await expect(cases.getByText('Book a room', { exact: false })).toHaveCount(0);
  // a case opens as its own page: titled by it, Back goes to Cases
  await cases.getByRole('link', { name: /Summarise the incident thread/ }).click();
  await expect(page).toHaveURL(/\/agents\/admin\/scout\/cases\/[^/]+$/);
  await expect(page).toHaveTitle(/^Summarise the incident thread/);
  const opened = page.getByRole('main');
  await expect(opened.getByText('One thing needs you')).toBeVisible();
  await expect(opened.getByRole('listitem').filter({ hasText: 'Post the summary in #incidents' })).toBeVisible();
  // the ledger reads like the chat: each message with who wrote it and when
  await expect(opened.getByRole('article', { name: /^Sara at/ }).first()).toBeVisible();
  await expect(
    opened
      .getByRole('article', { name: /^Scout at/ })
      .filter({ hasText: '09:12 alerts fired' })
      .first(),
  ).toBeVisible();
  // your private exchange sits in the timeline where it happened, folded
  await expect(opened.getByText('You → Scout').first()).toBeVisible();
  await opened.getByText('Scout → you').last().click(); // a tap opens it whole
  await expect(opened.getByText(/09:31/).first()).toBeVisible();
  const refused = opened.getByRole('article', { name: 'Scout to nobody named' });
  await expect(refused).toContainText('Refused');
  await expect(refused).toContainText('"to" is required');
  // asked, and its decision attached under it with its own time; the state's history is a tap away
  const asked = opened.getByLabel('Approval: Post the summary in #general');
  await expect(asked.getByLabel('Decision: Post the summary in #general')).toContainText('Replaced');
  await asked.getByRole('button', { name: 'Replaced' }).click();
  await expect(page.getByRole('tooltip')).toContainText(/received .* → replaced/);
  await expect(opened.getByLabel('Approval: Post the summary in #incidents')).toContainText('Needs you');
  // one way to the chat app per case, in the page's toolbar
  await expect(opened.getByRole('link', { name: /^(Decide|Case) in|^(Their|Your) thread/ })).toHaveCount(0);
  await expect(page.getByRole('toolbar', { name: 'Case' }).getByRole('link', { name: 'Open in Slack' })).toBeVisible();
  if (shots) {
    await page.screenshot({ path: `${shots}/${info.project.name}_case_open.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: `${shots}/${info.project.name}_case_open_phone.png`, fullPage: true });
  }
  await page.getByRole('button', { name: /Cases/ }).first().click();
  await expect(page).toHaveURL(/scout#cases$/);
  // errands are cases too
  await cases.getByRole('combobox', { name: 'Show' }).click();
  await page.getByRole('option', { name: /^All/ }).click();
  await expect(cases.getByText('errand', { exact: true })).toBeVisible();
  // an errand runs in a thread in your DM: each entry says who saw it, and only two reached Omar
  await cases.getByRole('link', { name: /Book the meeting room/ }).click();
  const errand = page
    .getByRole('main')
    .getByRole('region', { name: "The conversation in Scout's records" })
    .filter({ hasText: 'Omar' });
  await expect(errand).toContainText('Omar saw 2 of 6 messages');
  await expect(errand.locator('img[alt="Omar"]').first()).toBeVisible(); // his picture in Slack, not "O"
  await expect(errand.getByRole('article', { name: /^Omar at/ })).toContainText('In the thread with Omar');
  const reply = errand.getByRole('article', { name: /^Scout at/ });
  await expect(reply).toHaveCount(1);
  await expect(reply).toContainText('Booked: Room 2 at 10:00.');
  await expect(reply).toContainText('In the thread with Omar');
  // what only you saw, folded on its own rail: never shown as said to him
  await expect(errand.getByRole('article', { name: 'Scout → you · Only you' })).toHaveCount(2);
  await expect(errand.getByRole('article', { name: 'Scout → you · Only you' }).first()).toContainText(
    'Booked Room 2 and told Omar.',
  );
  await expect(errand.getByRole('article', { name: 'You → Scout · Only you' })).toContainText('Put it on my calendar too.');
  const t3 = errand.getByRole('article', { name: 'Scout → you · In T3 · you and the agent' });
  await expect(t3).toContainText('Room 2 seats 8');
  if (shots) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await errand.screenshot({ path: `${shots}/${info.project.name}_errand_audience.png` });
  }
});

test('cases: the thread as it stands in Slack, people and apps, edits and deletions, the summary on top @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/agents/admin/scout#cases');
  await settled(page);
  const cases = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Cases' }) });
  await cases.getByRole('combobox', { name: 'Show' }).click();
  await page.getByRole('option', { name: /^All/ }).click();
  // Sara's case from #incidents on its own page; the folded private rows inside stay folded
  await cases.getByRole('link', { name: /Draft the release notes/ }).click();
  const main = page.getByRole('main');
  const summary = main.getByRole('region', { name: 'Summary so far' });
  await expect(summary).toContainText('postmortem summary of the incident thread');
  const thread = main.getByRole('region', { name: 'The conversation in #incidents' });
  await expect(thread).toContainText('Sara saw 5 of 6 messages');
  await expect(page.getByRole('toolbar', { name: 'Case' }).getByRole('link', { name: 'Open in Slack' })).toBeVisible();
  await expect(thread.getByRole('article', { name: /^Sara at/ }).first()).toContainText('summarise the incident thread');
  await expect(thread.getByRole('article', { name: /^Floos at/ }).first()).toContainText('APP');
  // an edit is marked beside the time, as in Slack
  const edited = thread.getByRole('article', { name: /^Sara at/ }).filter({ hasText: 'Include the timeline too' });
  await expect(edited).toContainText('edited');
  // your private message sits in the timeline where it happened, folded to its first words
  await expect(thread).toContainText('You → ScoutOnly youKeep it under a page, please');
  await expect(thread).toContainText('timeline.png');
  await expect(thread).toContainText('This message was deleted.');
  await expect(main.getByText('You → Scout').first()).toBeVisible();
  // your DM copy's progress, and a way to make it again
  await expect(thread.getByRole('status')).toContainText('Copying into your Slack DM · 3 of 5');
  await expect(thread.getByRole('button', { name: 'Copy again' })).toBeVisible();
});

test('companion polls: results with voters, and the open ones can be changed (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const sent: Record<string, unknown>[] = [];
  await page.route(/\/api\/companions\/scout\/poll$/, (route) => {
    sent.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  await page.goto('/agents/admin/scout#polls');
  await settled(page);
  const polls = page.locator('#polls');
  await expect(polls.getByText(/people? voted|No votes yet/).first()).toBeVisible();
  await expect(polls.getByRole('button', { name: 'Close the poll now' })).toHaveCount(0);
  await polls.locator('[aria-expanded="false"]:not([aria-haspopup])').first().click();
  const choice = polls.getByRole('button', { name: 'Single choice' }).first();
  if (await choice.count()) {
    const multiple = await polls.getByRole('button', { name: 'Multiple choice', pressed: true }).count();
    await polls
      .getByRole('button', { name: multiple ? 'Single choice' : 'Multiple choice' })
      .first()
      .click();
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ multiple: !multiple });
    const closes = polls.locator('input[type="datetime-local"]').first();
    await closes.fill('2030-01-01T12:00');
    await closes.press('Enter');
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]?.closes).toBe(new Date('2030-01-01T12:00').getTime() / 1000);
  }
});

const PULL = {
  repo: 'example/app',
  url: 'https://github.com/example/app/pull/1',
  draft: false,
  avatar: '',
  additions: 12,
  deletions: 3,
  created: '2026-11-01T10:00:00Z',
  head: 'abc',
  ci: 'passing',
  review: null,
  outcome: 'unreviewed',
};

/** `github: null` stands for a companion without a GitHub App. */
async function withPulls(page: Page, github: Record<string, unknown>, items: Record<string, unknown>[]) {
  await page.route(/\/api\/companions\/scout$/, async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as Record<string, unknown>;
    json.pulls = { github, me: 'example-admin', items };
    await route.fulfill({ response, json });
  });
}

test('pull requests: mine first, searchable, and Review sends the agent (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const asked: Record<string, unknown>[] = [];
  let refreshed = 0;
  await page.route(/\/api\/companions\/scout\/pulls$/, (route) => {
    refreshed += 1;
    return route.fulfill({ json: { ok: true, message: 'Refreshing.' } });
  });
  await page.route(/\/api\/companions\/scout\/review$/, (route) => {
    asked.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  await withPulls(
    page,
    {
      ready: true,
      bot: 'scout-example',
      accounts: ['example'],
      at: Date.now() / 1000 - 600,
      error: '' /* stale: the page refreshes it */,
    },
    [
      {
        ...PULL,
        id: 'example/app#5922',
        number: 5922,
        title: 'test(api): remove duplicate cases',
        author: 'example-admin',
        labels: [{ name: 'lane:green', color: '0e8a16' }],
        updated: '2026-11-02T10:00:00Z',
      },
      {
        ...PULL,
        id: 'example/app#5026',
        number: 5026,
        title: 'feat(tree-wallet-mobile): read HealthKit',
        author: 'example-dev',
        labels: [],
        updated: '2026-11-01T10:00:00Z',
        review: {
          status: 'done',
          outcome: '2 findings (1 blocking) · QA found problems',
          task: 't',
          head: 'old',
          at: '',
          counts: { findings: 2, blocking: 1, open: 0, open_blocking: 0, qa: 'fail' },
        },
        outcome: 'blocking',
      },
    ],
  );
  await page.goto('/agents/admin/scout#pulls');
  await settled(page);
  const section = page.locator('#pulls');
  await expect.poll(() => refreshed).toBeGreaterThan(0);
  const rows = section.getByTestId('pull');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('#5922');
  await expect(section.getByText('Authored')).toBeVisible();
  await expect(rows.nth(1)).toContainText('1 blocking');
  await expect(rows.nth(1)).toContainText('QA ✗');
  await expect(rows.nth(1).getByTitle('2 findings (1 blocking) · QA found problems')).toBeVisible();
  await expect(rows.nth(1).getByText('new commits', { exact: true })).toBeVisible();
  await section.getByRole('searchbox').fill('label:green');
  await expect(rows).toHaveCount(1);
  await rows.first().getByRole('button', { name: 'Review' }).click();
  await expect.poll(() => asked).toEqual([{ pr: 'example/app#5922' }]);
  await expect(rows.first().getByText('Starting…')).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' }); // the page keeps polling while it starts
});

test('pull requests: without a GitHub App the page says how to connect one @one-theme', async ({ page }) => {
  await guard(page);
  await withPulls(page, { ready: false, bot: '', accounts: [], at: 0, error: 'not set up' }, []);
  await page.goto('/agents/admin/scout#pulls');
  await settled(page);
  await expect(page.locator('#pulls').getByText('Connect a GitHub App')).toBeVisible();
  await expect(page.locator('#pulls').getByText('companions/scout/github-app-id.txt', { exact: false })).toBeVisible();
});

test('companion tabs: switching tabs leaves the page where it is', async ({ page }) => {
  await guard(page);
  await page.goto('/agents/admin/scout');
  await settled(page);
  const before = await page.evaluate(() => window.scrollY);
  for (const name of [/History/, /Settings/]) {
    await page.getByRole('tab', { name }).click();
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => window.scrollY)).toBe(before);
  }
});

test('companion tabs: each view has its own URL and Back returns @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/agents/admin/scout');
  await settled(page);
  const tabs = page.getByRole('tablist', { name: 'Scout views' });
  await expect(tabs.getByRole('tab')).toHaveCount(3);
  await expect(tabs.getByRole('tab', { name: /Work/, selected: true })).toBeVisible();
  // the pull requests are one row on Work, opening their own page
  await page.getByRole('link', { name: /open pull requests?/ }).click();
  await expect(page).toHaveURL(/\/agents\/admin\/scout\/pulls$/);
  await expect(page.locator('#pulls')).toBeVisible();
  await page.goBack();
  await tabs.getByRole('tab', { name: /History/ }).click();
  await expect(page).toHaveURL(/#history$/);
  await expect(page.getByRole('combobox', { name: 'Outcome' })).toBeVisible();
  // History's title switches its kind, each kind at its own URL
  await page.getByRole('button', { name: 'Tasks, switch section' }).click();
  await page.getByRole('menuitemradio', { name: /^Cases/ }).click();
  await expect(page).toHaveURL(/#cases$/);
  await expect(page.getByRole('combobox', { name: 'Show' })).toBeVisible();
  await tabs.getByRole('tab', { name: /Settings/ }).click();
  await expect(page).toHaveURL(/#settings$/);
  // a setting opens as a page of its own, titled by it, and Back goes to Settings
  await page.getByRole('link', { name: /Notifications & routing/ }).click();
  await expect(page).toHaveURL(/\/agents\/admin\/scout\/settings\/routing$/);
  await expect(page).toHaveTitle(/^Notifications & routing/);
  await page
    .getByRole('button', { name: /Settings/ })
    .first()
    .click();
  await expect(page).toHaveURL(/#settings$/);
  await expect(tabs.getByRole('tab', { name: /Settings/, selected: true })).toBeVisible();
  await page.goBack();
  await page.goBack();
  await expect(page).toHaveURL(/#settings$/);
  await page.goBack();
  await expect(page).toHaveURL(/#cases$/);
  await page.goBack();
  await expect(page).toHaveURL(/#history$/);
  await page.goBack();
  await expect(tabs.getByRole('tab', { name: /Work/, selected: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Outcome' })).toHaveCount(0);
});

test('companion tabs: old links land in their new place @one-theme', async ({ page }) => {
  await guard(page);
  for (const [hash, url, inside] of [
    ['#overview', /scout#overview$/, page.getByRole('tab', { name: /Work/, selected: true })],
    ['#pulls', /scout\/pulls$/, page.getByRole('combobox', { name: 'Filter pull requests' })],
    ['#tasks', /scout#tasks$/, page.getByRole('combobox', { name: 'Outcome' })],
    ['#polls', /scout#polls$/, page.locator('#polls')],
    ['#setup', /scout#setup$/, page.getByRole('tab', { name: /Settings/, selected: true })],
    ['#channels', /scout\/settings\/channels$/, page.getByRole('heading', { name: 'Chat apps' })],
    ['#instructions', /scout\/settings\/instructions$/, page.getByRole('heading', { name: 'Instructions' })],
    ['#secrets', /scout\/settings\/connection$/, page.getByRole('heading', { name: 'Connection', level: 1 })],
    ['#logs', /scout\/settings\/diagnostics$/, page.getByRole('region', { name: 'Health' })],
  ] as const) {
    await page.goto(`/agents/admin/scout${hash}`);
    await settled(page);
    await expect(page).toHaveURL(url);
    await expect(inside.first()).toBeVisible();
  }
});

test('companion tabs: three that fit a phone, never a strip that scrolls sideways @phone', async ({ page }) => {
  await guard(page);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/agents/admin/scout');
  await settled(page);
  const list = page.getByRole('tablist', { name: 'Scout views' });
  const box = await list.boundingBox();
  const main = await page.getByRole('main').boundingBox();
  expect(box && main && box.x >= main.x && box.x + box.width <= main.x + main.width).toBe(true);
  for (const tab of await list.getByRole('tab').all()) {
    const t = await tab.boundingBox();
    expect(t && box && t.x >= box.x - 1 && t.x + t.width <= box.x + box.width + 1).toBe(true);
  }
});

test('long lists come a page at a time @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/agents/admin/scout');
  await settled(page);
  const older = page.getByRole('button', { name: 'Older' }).first();
  if (await older.count()) {
    const first = await page.locator('main').innerText();
    await older.click();
    await expect(page.getByText(/^2 \/ \d+$/).first()).toBeVisible();
    expect(await page.locator('main').innerText()).not.toEqual(first);
    await expect(page.getByRole('button', { name: 'Newer' }).first()).toBeEnabled();
  }
});

test('logs open with text @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/services');
  await settled(page);
  await page.getByRole('button', { name: 'Logs' }).first().click();
  const pre = dialog(page).locator('pre[data-logs]');
  await expect(pre).toBeVisible();
  await expect(pre).not.toHaveText(/Fetching the last/, { timeout: 30_000 });
  await dialog(page).getByRole('button', { name: 'Close' }).click();
  await expect(dialog(page)).toHaveCount(0);
});

test('a secret opens read-only and closes @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/secrets');
  await settled(page);
  await page.getByRole('button', { name: 'View', exact: true }).first().click();
  const value = dialog(page).locator('textarea');
  await expect(value).toBeVisible();
  await expect(value).toHaveAttribute('readonly', '');
  await dialog(page).getByRole('button', { name: 'Close' }).click();
  await expect(dialog(page)).toHaveCount(0);
});

test('a secret explains itself @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/secrets');
  await settled(page);
  await page
    .getByRole('button', { name: /^About / })
    .first()
    .click();
  await expect(page.getByText('How to get or replace it:').first()).toBeVisible();
  await page.keyboard.press('Escape');
});

test('task filters @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/agents/admin/scout#tasks');
  await settled(page);
  // the kind is one short segmented row, how it went a dropdown beside it; the hub counts and filters them
  const kinds = page.getByRole('radiogroup', { name: 'Kind' });
  await expect(kinds.getByRole('radio')).toHaveText(['All4', 'Tasks2', 'Reviews1', 'Errands1']);
  await kinds.getByRole('radio', { name: /Errands/ }).click();
  const rows = page.locator('tbody tr');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Errand · for Omar');
  await page.getByRole('combobox', { name: 'Outcome' }).click();
  await page.getByRole('option', { name: 'Working · 0' }).click();
  await expect(page.getByText('No task matches these filters.')).toBeVisible();
  await kinds.getByRole('radio', { name: /All/ }).click();
  await expect(rows).toHaveCount(2); // t1 waits on you, t2 works
});

test('task filters: a phone has one segmented row, the page tabs @phone', async ({ page }) => {
  await guard(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/agents/admin/scout#tasks');
  await settled(page);
  await expect(page.getByRole('radiogroup')).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Kind' }).click();
  await page.getByRole('option', { name: 'Reviews · 1' }).click();
  const rows = page.locator('tbody tr');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Review example/app#12');
});

test('restart asks first and goes nowhere in tests @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/services');
  await settled(page);
  await page.getByRole('button', { name: 'Restart' }).first().click();
  const confirm = page.getByRole('alertdialog', { name: /^Restart .+\?$/ });
  await expect(confirm).toBeVisible();
  await expect(confirm.getByRole('button', { name: 'Restart' })).toBeVisible();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);
});

test('a restart the hub took shows as restarting on its container (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/services');
  await settled(page);
  await page.getByRole('button', { name: 'Restart' }).first().click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Restart' }).click();
  await expect(page.getByText('Restarting…').first()).toBeVisible();
});

test('a phone says so when the hub stops answering @phone @one-theme', async ({ page }) => {
  await guard(page);
  await page.route(/\/api\/events$/, (route) => route.abort()); // no live stream: the pages poll
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await settled(page);
  // the next poll fails, and its retries
  await page.route(/\/api\/nav$/, (route) => route.abort());
  await expect(page.locator('output').getByText('Reconnecting…')).toBeVisible({ timeout: 30_000 });
});

test('companion settings: the QA repository is picked from the private repos the App sees, not typed @one-theme', async ({
  page,
}) => {
  await guard(page);
  let saved: Record<string, unknown> | null = null;
  await page.route(/\/api\/companions\/scout\/settings$/, (route) => {
    saved = route.request().postDataJSON() as Record<string, unknown>;
    return route.fulfill({ json: { ok: true, message: '(test) not saved' } });
  });
  await page.goto('/agents/admin/scout#settings');
  await settled(page);
  // each page's row says its values in one line and opens the page
  const row = page.getByRole('link', { name: /Pull request reviews/ });
  await expect(row).toContainText('4 at a time');
  await row.click();
  await expect(page).toHaveURL(/\/settings\/reviews$/);
  const picker = page.getByRole('combobox', { name: 'QA screenshots repository' });
  await picker.fill('qa');
  await expect(page.getByRole('option')).toHaveCount(1);
  await page.getByRole('option', { name: 'example/qa-evidence' }).click();
  // nothing goes until Save
  await page.waitForTimeout(300);
  expect(saved).toBeNull();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => saved).toMatchObject({ key: 'qa_evidence_repo', value: 'example/qa-evidence' });
});

test('companion settings: who can use it is one card, a folding section per chat app, WhatsApp people added by number @one-theme', async ({
  page,
}) => {
  await guard(page);
  // Scout on WhatsApp too, not linked yet
  await page.route('**/api/companions/scout', async (route) => {
    const body = (await (await route.fetch()).json()) as { apps: object[] };
    const whatsapp = { id: 'whatsapp', name: 'WhatsApp', connected: true, home: false, paused: false, features: [] };
    body.apps = [...body.apps, { ...whatsapp, state: 'pairing', detail: 'not linked', since: null, link: '' }];
    await route.fulfill({ json: body });
  });
  let added: unknown = null;
  await page.route('**/api/companions/scout/whatsapp-allow', async (route) => {
    added = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true, message: '(test) not added' } });
  });
  await page.goto('/agents/admin/scout#settings');
  await settled(page);
  const who = page.getByRole('list', { name: 'Who can use Scout' });
  const slack = who.getByRole('link', { name: /Slack/ });
  const wa = who.getByRole('link', { name: /WhatsApp/ });
  await expect(slack).toContainText('Review before sending · only you');
  await expect(wa).toContainText('only you');
  await wa.click();
  await expect(page).toHaveURL(/\/settings\/who-whatsapp$/);
  await page.getByRole('textbox', { name: 'Their number' }).fill('+49 170 1234567');
  await page.getByRole('button', { name: 'Add' }).click();
  await expect.poll(() => added).toEqual({ phone: '+49 170 1234567' });
  await page.goBack();
  await who.getByRole('link', { name: /Slack/ }).click();
  await expect(page.getByRole('combobox', { name: 'Add a person' })).toBeVisible();
});

test('tasks: filter by who asked, and Slack links read as links @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/agents/admin/scout#tasks');
  await settled(page);
  const tasks = page.getByRole('tabpanel', { name: /History/ }); // History opens on its tasks
  await expect(tasks.getByRole('link', { name: 'example/app#12' })).toHaveAttribute('href', /pull\/12/);
  await expect(tasks).not.toContainText('<https://');
  await page.getByRole('combobox', { name: 'Asked by' }).click();
  // everyone who asked, with the hub's count of their tasks
  await expect(page.getByRole('option')).toHaveText(['Anyone · 4', 'You · 1', 'Omar · 1', 'Sara · 2']);
  await page.getByRole('option', { name: 'Sara · 2' }).click();
  await expect(tasks).toContainText('Summarise the incident thread');
  await expect(tasks).toContainText('started by Sara in the requests channel #asks · approved by Admin');
  await expect(tasks).not.toContainText('Review example/app#12');
});

test('no tab bar sticks: the only bar over the page is the shell’s', async ({ page }) => {
  await guard(page);
  await page.goto('/agents/admin/scout#cases');
  await settled(page);
  const sticky = await page.evaluate(
    () => [...document.querySelectorAll('main *')].filter((e) => getComputedStyle(e).position === 'sticky').length,
  );
  expect(sticky).toBe(0);
});

// The Channels page as a person (sign-in off: the hub takes who from this header)
const SARA = { 'X-Agentlab-User': 'sara@example.com' };
const CHANNELS_READ = /\/api\/channels(\?.*)?$/;

// What GET /api/channels answers, with `more` of the viewer's own channels after the real ones
async function withChannels(page: Page, more: () => object[]) {
  await page.route(CHANNELS_READ, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const body = (await (await route.fetch()).json()) as { mine: object[] };
    body.mine = [...body.mine, ...more()];
    await route.fulfill({ json: body });
  });
}

// What POST /api/channels and /api/channels/<id>/<what> were asked
async function channelActs(page: Page, asked: unknown[]) {
  await page.route(/\/api\/channels(\/[\w-]+\/[\w-]+)?$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    asked.push([new URL(route.request().url()).pathname, route.request().postDataJSON()]);
    await route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
}

test('channels: a live one sends you a test; a new one is added from the Channels page (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.setExtraHTTPHeaders({ 'X-Agentlab-User': 'admin@example.com' });
  const asked: unknown[] = [];
  await page.route('**/api/companions/scout/test', async (route) => {
    asked.push(['test', route.request().postDataJSON()]);
    await route.fulfill({ json: { message: '(test) not sent' } });
  });
  await channelActs(page, asked);
  await page.goto('/agents/admin/scout#channels');
  await settled(page);
  const slack = page.getByRole('region', { name: 'Slack' });
  await expect(slack).toContainText('Live');
  await slack.getByRole('button', { name: 'Send me a test' }).click();
  await page.getByRole('link', { name: 'Manage channels' }).click();
  await expect(page).toHaveURL(/\/channels$/);
  await settled(page);
  await expect(page.getByRole('list', { name: 'Your channels' })).toContainText(/slack/i);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Add a channel' });
  await expect(sheet.getByText('WhatsApp', { exact: true })).toBeVisible();
  await sheet.getByText('Telegram', { exact: true }).click();
  await sheet.getByRole('button', { name: 'Add Telegram' }).click();
  await expect(sheet).toHaveCount(0);
  expect(asked).toEqual([
    ['test', { app: 'slack' }],
    ['/api/channels', { app: 'telegram', label: '' }],
  ]);
});

test('channels: one waiting for its token says so, and its channel shows where to get it; one waiting for you shows the QR and the bot link', async ({
  page,
}) => {
  await guard(page);
  await page.setExtraHTTPHeaders(SARA);
  await page.goto('/agents/sara/helper#channels');
  await settled(page);
  const waiting = page.getByRole('region', { name: 'Telegram' });
  await expect(waiting).toContainText('To set up');
  await expect(waiting).toContainText('missing telegram-bot-token.txt');
  await waiting.getByRole('link', { name: 'Open Channels' }).click();
  await settled(page);
  await page
    .getByRole('list', { name: 'Your channels' })
    .getByRole('link', { name: /telegram/i })
    .click();
  await settled(page);
  const tokens = page.getByRole('region', { name: 'Tokens' });
  await expect(tokens.getByRole('button', { name: /You \(Telegram user ID\)/ })).toContainText('Set');
  const token = tokens.getByRole('button', { name: /Bot token/ });
  await expect(token).toContainText('Not set');
  await token.click();
  const sheet = page.getByRole('dialog', { name: 'Bot token' });
  await expect(sheet).toContainText('In Telegram: @BotFather → /mybots → the bot → API Token');
  await sheet.press('Escape');
  // the same companion once its bot runs and you haven't pressed Start yet
  await page.route('**/api/companions/helper', async (route) => {
    const body = (await (await route.fetch()).json()) as { apps: object[] };
    body.apps = [{ ...body.apps[0], state: 'pairing', detail: '', link: 'https://t.me/helper_example_bot' }];
    await route.fulfill({ json: body });
  });
  await page.goto('/agents/sara/helper#channels');
  await settled(page);
  await expect(waiting).toContainText('Needs you');
  await expect(waiting.getByRole('img', { name: 'Telegram link to Helper' })).toBeVisible();
  await expect(waiting.getByRole('link', { name: 'Open the bot' })).toHaveAttribute('href', 'https://t.me/helper_example_bot');
});

// Sara's Discord channel as the Channels page shows it: its tokens not set, then live
const discordChannel = (state: string) => ({
  id: 'sara-discord',
  app: 'discord',
  label: 'Discord',
  state,
  reason: null,
  retries: 0,
  detail: '',
  link: null,
  attach: [],
  shared: false,
  takesMore: true,
  secrets: [
    {
      file: 'discord-owner.txt',
      label: 'You (Discord user ID)',
      how: 'Discord → Settings → Advanced → Developer Mode on.',
      required: true,
      set: state === 'live',
    },
    {
      file: 'discord-bot-token.txt',
      label: 'Bot token',
      how: 'discord.com/developers/applications → the app → Bot → Reset Token (shown once; resetting issues a new one).',
      required: true,
      set: state === 'live',
    },
  ],
});

test('channels: Discord from a sheet, where its tokens come from, then live (intercepted)', async ({ page }, info) => {
  await guard(page);
  await page.setExtraHTTPHeaders(SARA);
  const asked: unknown[] = [];
  await channelActs(page, asked);
  let added: object[] = [];
  await withChannels(page, () => added);
  await page.goto('/channels');
  await settled(page);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Add a channel' });
  await sheet.getByText('Discord', { exact: true }).click();
  await sheet.getByRole('textbox', { name: 'Name' }).fill('Gaming');
  if (shots) await sheet.screenshot({ path: `${shots}/${info.project.name}_discord_add.png` });
  await sheet.getByRole('button', { name: 'Add Discord' }).click();
  expect(asked).toEqual([['/api/channels', { app: 'discord', label: 'Gaming' }]]);
  // agentctl has added it: first it waits for its tokens, then it runs
  added = [discordChannel('unconfigured')];
  await page.goto('/channels/sara-discord');
  await settled(page);
  const tokens = page.getByRole('region', { name: 'Tokens' });
  await expect(tokens.getByRole('button', { name: /Bot token/ })).toContainText('Not set');
  await tokens.getByRole('button', { name: /Bot token/ }).click();
  await expect(page.getByRole('dialog', { name: 'Bot token' })).toContainText('discord.com/developers/applications');
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_discord_setup.png` });
  added = [discordChannel('live')];
  await page.goto('/channels/sara-discord');
  await settled(page);
  await expect(page.getByRole('list', { name: 'State' })).toContainText('Live');
  await expect(tokens.getByRole('button', { name: /Bot token/ })).toContainText('Set');
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_discord_live.png` });
});

// Sara's WhatsApp channel, her phone not linked yet; the code it shows comes from `link()`
async function whatsappChannel(page: Page, link: () => object | null, asked: unknown[]) {
  await page.setExtraHTTPHeaders(SARA);
  await withChannels(page, () => [
    {
      id: 'sara-whatsapp',
      app: 'whatsapp',
      label: 'WhatsApp',
      state: 'pairing',
      reason: null,
      retries: 0,
      detail: asked.length ? 'linking' : 'not linked',
      link: link(),
      attach: [],
      shared: true,
      takesMore: true,
      secrets: [],
    },
  ]);
  await channelActs(page, asked);
}

// a tiny PNG standing for the QR code WhatsApp gives
const QR_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

async function linkWhatsappByQr(page: Page) {
  await guard(page);
  const asked: unknown[] = [];
  let link: object | null = null;
  await whatsappChannel(page, () => link, asked);
  await page.goto('/channels/sara-whatsapp');
  await settled(page);
  const wa = page.getByRole('region', { name: 'Link your phone' });
  await expect(wa.getByRole('img')).toHaveCount(0);
  link = { state: 'qr', qr: QR_PNG, expires: Date.now() / 1000 + 50 };
  await wa.getByRole('button', { name: 'Show a QR code' }).click();
  await expect(wa.getByRole('img', { name: 'WhatsApp code to link WhatsApp' })).toBeVisible();
  await expect(wa).toContainText('Linked devices → Link a device');
  expect(asked).toEqual([['/api/channels/sara-whatsapp/whatsapp-link', {}]]);
  return wa;
}

async function linkWhatsappByCode(page: Page) {
  await guard(page);
  const asked: unknown[] = [];
  let link: object | null = null;
  await whatsappChannel(page, () => link, asked);
  await page.goto('/channels/sara-whatsapp');
  await settled(page);
  const wa = page.getByRole('region', { name: 'Link your phone' });
  await wa.getByRole('button', { name: 'Link with a code' }).click();
  await wa.getByRole('textbox', { name: /country code/ }).fill('+49 170 1234567');
  link = { state: 'code', code: 'ABCD-EFGH', expires: Date.now() / 1000 + 160 };
  await wa.getByRole('button', { name: 'Get a code' }).click();
  await expect(wa).toContainText('ABCD-EFGH');
  await expect(wa).toContainText('Link with phone number instead');
  expect(asked).toEqual([['/api/channels/sara-whatsapp/whatsapp-link', { phone: '+49 170 1234567' }]]);
  return wa;
}

test('channels: link WhatsApp by a QR code, or with a code on the phone itself (intercepted) @one-theme', async ({ page }) => {
  await linkWhatsappByQr(page);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await linkWhatsappByCode(page);
  await page.unrouteAll({ behavior: 'ignoreErrors' }); // the page's polling must not outlive the test
});

test('channels: linking WhatsApp fits a phone, by QR code or by code (intercepted) @phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  for (const link of [linkWhatsappByQr, linkWhatsappByCode]) {
    const wa = await link(page);
    const box = await wa.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 375).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

// a companion on Slack and Telegram with nothing set yet (or these rules): what GET .../routing answers
const routing = (rules: object[] = []) => ({
  notices: { approval: 'origin', question: 'origin', finished: 'origin', failed: 'origin', review: 'origin' },
  rules,
  broken: [],
  apps: ['slack', 'telegram'],
  home: 'slack',
});

test('routing: each kind of notice goes where you pick (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const asked: unknown[] = [];
  await page.route('**/api/companions/scout/routing', (route) => route.fulfill({ json: routing() }));
  await page.route('**/api/companions/scout/notice', async (route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill({ json: { message: '(test) not sent' } });
  });
  await page.goto('/agents/admin/scout#routing');
  await settled(page);
  const notices = page.getByRole('region', { name: 'Notices' });
  await notices.getByRole('button', { name: 'Where approvals go: where the work started' }).click();
  await page.getByRole('menuitemradio', { name: 'Telegram' }).click();
  expect(asked).toEqual([{ kind: 'approval', dest: 'telegram' }]);
});

const rule = (id: string, position: number, note: string) => ({
  id,
  position,
  enabled: true,
  note,
  match: { work: ['review'], came_in_on: 'slack' },
  action: { do: 'notify', to: 'telegram' },
});

// two rules; the dry run says the first notify rule decides, and every notice goes to Telegram
async function routeRules(page: Page, asked: unknown[]) {
  const saved = [rule('a1', 0, 'First'), rule('b2', 1, 'Reviews from Slack')];
  await page.route('**/api/companions/scout/routing', (route) => route.fulfill({ json: routing(saved) }));
  for (const what of ['rule', 'rule-move', 'rule-delete']) {
    await page.route(`**/api/companions/scout/${what}`, async (route) => {
      asked.push([what, route.request().postDataJSON()]);
      await route.fulfill({ json: { message: '(test) not sent' } });
    });
  }
  await page.route('**/api/companions/scout/routing/try', async (route) => {
    const where = { to: 'telegram', origin: false, why: 'rule "First"' };
    const notices = Object.fromEntries(['approval', 'question', 'finished', 'failed', 'review'].map((k) => [k, where]));
    const first = { notify: 'a1', instructions: null, approval: null, post: null };
    await route.fulfill({ json: { ok: true, message: { ...where, notices, first } } });
  });
}

test('routing rules: a token saves in place, a drag moves a rule, a right-click duplicates one, and a new one is added (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked: unknown[] = [];
  await routeRules(page, asked);
  await page.goto('/agents/admin/scout#routing');
  await settled(page);
  const rules = page.getByRole('region', { name: 'Rules' });
  await expect(rules.getByText('Right now its notices go to Telegram.')).toBeVisible();
  await expect(rules.getByText('Rule “First” comes first, so this one never applies. Drag it higher.')).toBeVisible();
  await rules.getByRole('button', { name: 'Where its notices go: Telegram' }).first().click();
  await page.getByRole('menuitemradio', { name: 'Home (Slack)' }).click();
  const second = rules.getByRole('listitem').nth(1);
  const handle = await second.getByRole('button', { name: 'Move Reviews from Slack' }).boundingBox();
  const top = await rules.getByRole('listitem').first().boundingBox();
  if (!handle || !top) throw new Error('no rules drawn');
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  for (const y of [handle.y - 10, top.y + 20, top.y + 4]) await page.mouse.move(handle.x + handle.width / 2, y, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => asked.length).toBe(2);
  await rules.getByText('Reviews from Slack').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await rules.getByRole('button', { name: 'Add a rule' }).click();
  await rules.getByRole('button', { name: 'What it does: send its notices' }).last().click();
  await page.getByRole('menuitemradio', { name: 'Hold every post' }).click();
  await rules.getByRole('button', { name: 'Add the rule' }).click();
  await expect(rules.getByRole('button', { name: 'Add the rule' })).toBeHidden();
  const tryIt = page.getByRole('region', { name: 'Try it' });
  await expect(tryIt).toContainText('Approvals go to Telegram');
  await expect(tryIt).toContainText('rule “First”');
  expect(asked).toEqual([
    ['rule', { id: 'a1', match: rule('a1', 0, '').match, action: { do: 'notify', to: 'home' }, note: 'First', enabled: true }],
    ['rule-move', { id: 'b2', up: true }],
    [
      'rule',
      { match: rule('b2', 1, '').match, action: rule('b2', 1, '').action, note: 'Reviews from Slack (copy)', enabled: true },
    ],
    ['rule', { match: {}, action: { do: 'approval' }, note: '', enabled: true }],
  ]);
});

test('routing rules: on a phone a rule opens in a sheet and saves together (intercepted) @phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await guard(page);
  const asked: unknown[] = [];
  await routeRules(page, asked);
  await page.goto('/agents/admin/scout#routing');
  await settled(page);
  await page.getByRole('button', { name: 'Edit Reviews from Slack' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit Reviews from Slack' });
  await sheet.getByRole('button', { name: 'Who asked: anyone' }).click();
  await page.getByRole('menuitemradio', { name: 'Someone else' }).click();
  await expect(sheet.getByRole('button', { name: 'Who asked: someone else' })).toBeVisible();
  expect(asked).toEqual([]);
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet).toBeHidden();
  expect(asked).toEqual([['rule', expect.objectContaining({ id: 'b2', match: { ...rule('b2', 1, '').match, by: 'person' } })]]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('instructions: a line in both boxes is pointed out, and keeping it in one saves that box (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked: unknown[] = [];
  await page.route('**/api/companions/scout/instructions', async (route) => {
    if (route.request().method() === 'POST') {
      asked.push(route.request().postDataJSON());
      await route.fulfill({ json: { message: '(test) not sent' } });
      return;
    }
    await route.fulfill({ json: { instructions: { companion: 'Never promise a deadline.', slack: '' } } });
  });
  await page.goto('/agents/admin/scout#instructions');
  await settled(page);
  const box = page.getByRole('region', { name: 'Instructions' });
  await box.getByRole('textbox', { name: 'On Slack' }).fill('Use threads.\nnever promise a deadline.');
  await expect(box).toContainText("Also in the companion's instructions");
  await box.getByRole('button', { name: 'Keep only there' }).click();
  await expect(box).not.toContainText("Also in the companion's instructions");
  expect(asked).toEqual([{ scope: 'slack', text: 'Use threads.' }]);
});

test('one bar moves between an agent and its companions, and marks where you are', async ({ page }) => {
  await guard(page);
  await page.goto('/agents/admin');
  await settled(page);
  const bar = page.getByRole('navigation', { name: 'admin and its companions' });
  const here = bar.locator('[aria-current="page"]'); // where you are is marked, not a link to itself
  await expect(here).toContainText('admin');
  await expect(bar.getByRole('link', { name: /^admin/ })).toHaveCount(0);
  await bar.getByRole('link', { name: /^Scout/ }).click();
  await expect(page).toHaveURL(/\/agents\/admin\/scout$/);
  await expect(here).toContainText('Scout');
  await bar.getByRole('link', { name: /^admin/ }).click();
  await expect(page).toHaveURL(/\/agents\/admin$/);
  // every page under the agent has the bar, Sign-ins included
  await bar.getByRole('link', { name: /Sign-ins/ }).click();
  await expect(page).toHaveURL(/\/agents\/admin\/accounts$/);
  await expect(here).toContainText('Sign-ins');
  await expect(bar.getByRole('link', { name: /^Scout/ })).toBeVisible();
});

test('approvals: decide here instead of in Slack, and the card follows the companion @one-theme', async ({ page }) => {
  await guard(page);
  const asked: Record<string, unknown>[] = [];
  await page.route(/\/api\/companions\/scout\/decide$/, (route) => {
    asked.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { ok: true, message: '(test) Post it: Scout is on it.' } });
  });
  await page.goto('/agents/admin/scout');
  await settled(page);
  const approvals = page.getByRole('region', { name: 'Needs you' });
  await expect(approvals).toContainText('2 things need you'); // the menu's count for Scout: its task and request
  const post = approvals.getByRole('article', { name: 'Post this?' });
  await expect(post).toContainText('Postmortem summary');
  await expect(post).toContainText('for Sara');
  await expect(approvals.getByRole('article', { name: 'Omar asks' })).toContainText('rotate the staging database');
  await expect(approvals.getByRole('article', { name: 'Send to Omar?' })).toContainText('Send: done.'); // the hub's last
  await post.getByRole('button', { name: 'Post it' }).click();
  await expect.poll(() => asked).toEqual([{ id: 'item|t2|4', approve: true }]);
  await expect(post.getByRole('status')).toContainText('goes ahead in a few seconds'); // held in the hub, undoable
  await expect(post.getByRole('button', { name: 'Post it' })).toHaveCount(0); // never twice
  await expect(post.getByRole('status')).toContainText('Scout is on it', { timeout: 10_000 });
});

/** Records what the page asks a companion to decide, undo or change, and answers in the hub's words. */
async function decisions(page: Page) {
  const asked: { what: string; body: Record<string, unknown> }[] = [];
  const said = { decide: '(test) Post it: Scout acts in 6 s.', undo: 'Undone: nothing was sent.', change: '(test) Sent.' };
  await page.route(/\/api\/companions\/scout\/(decide|undo|change)$/, (route) => {
    const what = /(decide|undo|change)$/.exec(route.request().url())?.[1] as keyof typeof said;
    asked.push({ what, body: route.request().postDataJSON() as Record<string, unknown> });
    return route.fulfill({ json: { ok: true, message: said[what] } });
  });
  return asked;
}

test('needs you: one inbox across companions, what keeps a colleague waiting first, each row opens @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const inbox = page.getByRole('region', { name: 'Needs you' });
  const rows = inbox.getByRole('listitem');
  // what keeps someone waiting, oldest first (Sara's task, Sara's post, Omar's request); then the rest
  await expect(rows.nth(0)).toContainText('Draft the release notes');
  await expect(rows.nth(1)).toContainText('Post this?');
  await expect(rows.nth(1)).toContainText('For Sara · Scout');
  await expect(rows.nth(2)).toContainText('Omar asks');
  // people by their chat app picture (Omar has one), else their initial (Sara)
  await expect(rows.nth(2).locator('img')).toHaveAttribute('src', /^data:image\/svg/);
  await expect(rows.nth(1).locator('img')).toHaveCount(0);
  await expect(inbox.getByRole('link', { name: /Draft the release notes/ })).toHaveAttribute('href', '/agents/admin/scout#work');
  // how everything is doing: a row below (one "All good" line when nothing is wrong), the dashboard a tap away
  const status = page.getByRole('link', { name: /^(All good|\d+ things? not right)/ });
  await expect(status).toHaveAttribute('href', '/status');
  // recent activity under it, newest first, the whole feed a tap away
  const recent = page.locator('section', { has: page.getByRole('heading', { name: 'Recent' }) });
  await expect(recent).toContainText('coolify.token changed');
  await recent.getByRole('link', { name: 'All activity' }).click();
  await expect(page).toHaveURL(/\/activity$/);
  await expect(page.getByRole('heading', { name: 'Activity', level: 1 })).toBeVisible();
  await expect(page.getByText('agentlab-core deployed')).toBeVisible();
  await page.goto('/');
  await settled(page);
  await inbox.getByRole('button', { name: 'Post this?' }).click();
  const sheet = dialog(page);
  await expect(sheet).toContainText('Nothing is posted in your name without your OK.');
  await expect(sheet).toContainText('Exactly as it goes out');
  await expect(sheet).toContainText('Postmortem summary');
  await expect(sheet).toContainText('Scout on Slack');
  await expect(page).toHaveURL(/decision=scout%2Fitem%7Ct2%7C4/); // a link can open on it
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(page).not.toHaveURL(/decision=/);
});

test('decision sheet: Approve goes after 6 s unless undone, Decline at once (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const asked = await decisions(page);
  await page.goto('/?decision=scout%2Fitem%7Ct2%7C4');
  await settled(page);
  await dialog(page).getByRole('button', { name: 'Post it' }).click();
  await expect(dialog(page)).toHaveCount(0);
  const undo = page.getByRole('button', { name: 'Undo' });
  // first: screen readers' live region repeats a toast's words
  await expect(page.getByText(/Goes out in \d s/).first()).toBeVisible();
  await undo.click();
  await expect(page.getByText('Undone: nothing was sent.').first()).toBeVisible();
  expect(asked).toEqual([
    { what: 'decide', body: { id: 'item|t2|4', approve: true } },
    { what: 'undo', body: { id: 'item|t2|4' } },
  ]);
  // a no needs no hold: no Undo
  await page.getByRole('region', { name: 'Needs you' }).getByRole('button', { name: 'Omar asks' }).click();
  await dialog(page).getByRole('button', { name: 'Decline' }).click();
  await expect.poll(() => asked.at(-1)).toEqual({ what: 'decide', body: { id: 'ask|C0REQ:7.1', approve: false } });
  await expect(undo).toHaveCount(0);
});

test('decision sheet: Change it… sends one line back to the companion (intercepted) @phone @one-theme', async ({ page }) => {
  await guard(page);
  const asked = await decisions(page);
  await page.goto('/');
  await settled(page);
  await page.getByRole('region', { name: 'Needs you' }).getByRole('button', { name: 'Omar asks' }).click();
  await expect(dialog(page)).toContainText('Omar asked');
  await expect(dialog(page).locator('img')).toHaveAttribute('src', /^data:image\/svg/); // his picture by "Who"
  await expect(dialog(page).getByRole('button', { name: 'Change it…' })).toHaveCount(0); // a companion says where it takes one
  await page.goto('/?decision=scout%2Fitem%7Ct2%7C4');
  await dialog(page).getByRole('button', { name: 'Change it…' }).click();
  await dialog(page).getByRole('textbox').fill('Say 09:40 UTC');
  await dialog(page).getByRole('button', { name: 'Send' }).click();
  await expect.poll(() => asked).toEqual([{ what: 'change', body: { id: 'item|t2|4', text: 'Say 09:40 UTC' } }]);
  await expect(dialog(page)).toHaveCount(0);
});

/** The overview as the hub sends it, changed by `edit` (a second request from Omar, a row put off). */
async function overviewWith(page: Page, edit: (d: Record<string, unknown>) => void) {
  await page.route(/\/api\/overview$/, async (route) => {
    const res = await route.fetch();
    const d = (await res.json()) as Record<string, unknown>;
    edit(d);
    await route.fulfill({ response: res, json: d });
  });
}

interface Need {
  decisions?: { id: string; who: string; title: string }[];
}

test('later: a row put off waits under Later; a swipe left only ever snoozes (intercepted) @phone @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked: unknown[] = [];
  await page.route(/\/api\/inbox\/snooze$/, (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: 'Put off for later.' } });
  });
  const decided: unknown[] = [];
  await page.route(/\/api\/companions\/scout\/decide$/, (route) => {
    decided.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: 'x' } });
  });
  await page.goto('/');
  await settled(page);
  const inbox = page.getByRole('region', { name: 'Needs you' });
  const row = inbox.getByRole('button', { name: 'Omar asks' });
  const box = await row.boundingBox();
  if (!box) throw new Error('no row');
  const at = (x: number) => ({
    pointerType: 'touch',
    pointerId: 7,
    isPrimary: true,
    clientX: x,
    clientY: box.y + box.height / 2,
  });
  await row.dispatchEvent('pointerdown', at(box.x + box.width - 20));
  for (const x of [box.x + box.width - 60, box.x + box.width - 140, box.x + 40]) await row.dispatchEvent('pointermove', at(x));
  await row.dispatchEvent('pointerup', at(box.x + 40));
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toMatchObject({ key: 'scout/ask|C0REQ:7.1' });
  expect(decided).toEqual([]); // never an answer
  await expect(dialog(page)).toHaveCount(0); // the drag was no tap
  // its sheet offers the same, by the clock
  await row.click();
  await dialog(page).getByRole('button', { name: 'Later: in 3 hours' }).click();
  await expect.poll(() => asked.length).toBe(2);
});

test('later: a row put off sits under Later with when it comes back, and Back now returns it @one-theme', async ({ page }) => {
  await guard(page);
  await overviewWith(page, (d) => {
    d.snoozed = { 'scout/ask|C0REQ:7.1': Date.now() / 1000 + 3600 };
  });
  await page.goto('/');
  await settled(page);
  const inbox = page.getByRole('region', { name: 'Needs you' });
  await inbox.getByText('Later · 1').click();
  await expect(inbox.getByRole('button', { name: /Omar asks/ })).toContainText('back ');
  await expect(inbox.getByRole('button', { name: /Post this\?/ })).toBeVisible();
});

test('approve all from one person: a confirm lists what goes, then each is approved with one Undo @one-theme', async ({
  page,
}) => {
  await guard(page);
  await overviewWith(page, (d) => {
    const need = (d.needs as Need[]).find((n) => n.decisions?.some((x) => x.who === 'Omar'));
    const omar = need?.decisions?.find((x) => x.who === 'Omar');
    if (need?.decisions && omar) need.decisions.push({ ...omar, id: 'ask|C0REQ:7.2', title: 'Omar asks again' });
  });
  const asked = await decisions(page);
  await page.goto('/?decision=scout%2Fask%7CC0REQ%3A7.1');
  await settled(page);
  await dialog(page).getByRole('button', { name: 'Approve all 2 from Omar…' }).click();
  const confirm = dialog(page).getByRole('region', { name: 'Approve all 2 from Omar' });
  await expect(confirm).toContainText('Omar asks again');
  expect(asked).toEqual([]); // nothing before the confirm
  await confirm.getByRole('button', { name: 'Approve all 2 from Omar' }).click();
  await expect
    .poll(() => asked.map((a) => a.body))
    .toEqual([
      { id: 'ask|C0REQ:7.1', approve: true },
      { id: 'ask|C0REQ:7.2', approve: true },
    ]);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => asked.filter((a) => a.what === 'undo').length).toBe(2);
});

test.describe('installable', () => {
  test.use({ serviceWorkers: 'allow' });
  test('a manifest from the favicon set, and a service worker that never caches what the hub says @one-theme', async ({
    page,
    request,
  }) => {
    await guard(page);
    const manifest = (await (await request.get('/manifest.webmanifest')).json()) as {
      display: string;
      icons: { src: string }[];
    };
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.map((i) => i.src)).toEqual(['/favicon.svg', '/apple-touch-icon.png', '/favicon-32.png']);
    const worker = await (await request.get('/sw.js')).text();
    expect(worker).not.toContain('caches.'); // only an offline page, made on the spot
    await page.goto('/notifications');
    await settled(page);
    await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()))).toBe(true);
    const here = page.locator('section', { has: page.getByRole('heading', { name: 'On this device' }) });
    await expect(here.getByRole('switch', { name: 'Notify me here' })).toBeVisible();
  });
});

test.describe('in an iPhone Safari tab', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  });
  test('notifications say they need the Home Screen, and offer no switch @one-theme', async ({ page }) => {
    await guard(page);
    await page.goto('/notifications');
    await settled(page);
    const here = page.locator('section', { has: page.getByRole('heading', { name: 'On this device' }) });
    await expect(here).toContainText('Add to Home Screen');
    await expect(here.getByRole('switch')).toHaveCount(0);
  });
});

test('live updates: a change notice from the hub refetches only the screen it names (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/api\/events$/, async (route) => {
    await held;
    await route.fulfill({
      headers: { 'Content-Type': 'text/event-stream' },
      body: 'retry: 600000\n\ndata: {"changed":["overview"]}\n\n',
    });
  });
  const asked: string[] = [];
  page.on('request', (r) => asked.push(new URL(r.url()).pathname));
  await page.goto('/');
  await settled(page);
  const count = (path: string) => asked.filter((p) => p === path).length;
  const [overviews, navs] = [count('/api/overview'), count('/api/nav')];
  release?.();
  await expect.poll(() => count('/api/overview')).toBeGreaterThan(overviews);
  expect(count('/api/nav')).toBe(navs); // the menu did not change: not asked again
});

test.describe('a new hub build', () => {
  // the stream names `build` (none: a quiet one) and ends, so the page reconnects for the next word every half second
  async function fakeBuild(page: Page) {
    const said = { build: '' };
    await page.route(/\/api\/events$/, (route) =>
      route.fulfill({
        headers: { 'Content-Type': 'text/event-stream' },
        body: `retry: 500\n\n${said.build ? `data: {"changed":[],"build":"${said.build}"}` : ': quiet'}\n\n`,
      }),
    );
    return said;
  }
  const setVisibility = (page: Page, state: 'hidden' | 'visible') =>
    page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  const mark = (page: Page) => page.evaluate(() => Object.assign(window, { sameLoad: true }));
  const sameLoad = (page: Page) => page.evaluate(() => 'sameLoad' in window);

  test('coming back to the app reloads it quietly, where it was (intercepted) @one-theme', async ({ page }) => {
    await guard(page);
    const said = await fakeBuild(page);
    await page.goto('/agents/admin/scout#cases');
    await settled(page);
    const url = page.url();
    await mark(page);
    await setVisibility(page, 'hidden');
    said.build = 'newer';
    const loaded = page.waitForEvent('load');
    await setVisibility(page, 'visible');
    await loaded;
    expect(await sameLoad(page)).toBe(false);
    expect(page.url()).toBe(url);
  });

  test('mid-typing it never reloads: a toast offers it once, and keeps the focus where it is (intercepted) @one-theme', async ({
    page,
  }) => {
    await guard(page);
    const said = await fakeBuild(page);
    await page.goto('/');
    await settled(page);
    await mark(page);
    const field = await openSearch(page);
    await field.pressSequentially('scou');
    said.build = 'newer';
    // the toast itself, not the screen reader's copy of its words
    const offer = page.locator('[data-slot="toast"]', { hasText: 'A new version of the hub is ready' });
    await expect(offer).toBeVisible();
    await expect(field).toBeFocused();
    await setVisibility(page, 'hidden'); // coming back while still typing: still no reload
    await setVisibility(page, 'visible');
    await page.waitForTimeout(1500); // a few more notices of the same build
    await expect(offer).toHaveCount(1);
    expect(await sameLoad(page)).toBe(true);
    await expect(field).toHaveValue('scou');
    said.build = '';
    const loaded = page.waitForEvent('load');
    await page.getByRole('button', { name: 'Reload' }).click();
    await loaded;
    expect(await sameLoad(page)).toBe(false);
  });
});

test('sent: an old #sent link opens it under History, and DMs to people filter out @one-theme', async ({ page }, info) => {
  await guard(page);
  await page.goto('/agents/admin/scout#sent');
  await settled(page);
  await expect(page.getByRole('tab', { name: /History/, selected: true })).toBeVisible();
  const sent = page.getByRole('tabpanel', { name: /History/ });
  await expect(sent.getByRole('heading', { name: /Sent/ })).toBeVisible();
  await expect(sent).toContainText('Booked the meeting room');
  const review = sent.getByRole('link', { name: 'app#12' });
  await expect(review).toHaveAttribute('href', 'https://github.com/example/app/pull/12');
  await expect(sent).toContainText('Review · 2 findings · QA verified');
  await expect(sent).toContainText('Not sent: Review result for app#12 · Slack refused the DM');
  if (shots) {
    await sent.screenshot({ path: `${shots}/${info.project.name}_sent.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await sent.screenshot({ path: `${shots}/${info.project.name}_sent_phone.png` });
  }
  await sent.getByRole('combobox', { name: 'Filter deliveries' }).click();
  await page.getByRole('option', { name: /^To people/ }).click();
  await expect(sent).toContainText('Shared the report');
  await expect(sent).not.toContainText('Booked the meeting room');
  await expect(sent).not.toContainText('2 findings');
});

test('display settings: three states per item @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/display');
  await settled(page);
  const modes = () => page.getByRole('radiogroup', { name: 'Recent activity' });
  await modes().getByRole('radio', { name: 'Always hide' }).click();
  await expect(modes().getByRole('radio', { name: 'Always hide' })).toHaveAttribute('aria-checked', 'true');
  await page.goto('/');
  await settled(page);
  await expect(page.getByRole('heading', { name: 'Recent activity' })).toHaveCount(0);
  await page.goto('/display');
  await settled(page);
  await modes().getByRole('radio', { name: 'Show', exact: true }).click();
  await expect(modes().getByRole('radio', { name: 'Show', exact: true })).toHaveAttribute('aria-checked', 'true');
});

test('presenting by shortcut hides infrastructure and leaves no trace @one-theme', async ({ page, request }) => {
  await guard(page);
  await page.goto('/services');
  await settled(page);
  await page.keyboard.press('Alt+Shift+KeyP');
  await expect(page).toHaveURL(/\/$/);
  const menu = page.locator('aside nav');
  await expect(menu.getByRole('link', { name: 'Services' })).toHaveCount(0);
  await expect(menu.getByRole('link', { name: 'Display' })).toHaveCount(0);
  await expect(page.getByText(/present/i)).toHaveCount(0);
  expect((await request.get('/api/services')).status()).toBe(404);
  expect((await request.get('/api/secrets/value?name=companions/scout/owner.txt')).status()).toBe(404);
  await page.keyboard.press('Alt+Shift+KeyP');
  await expect(menu.getByRole('link', { name: 'Services' })).toBeVisible();
});

// A control pushed past the edge of its card (clipped) or the screen can't be tapped; only deliberate scrollers may.
const CLIP_PATHS = [...SCREENS, '/agents/admin/scout#pulls', '/agents/admin/scout#tasks', '/agents/admin/scout#polls'];

/** `also` checks more on each screen while it is open: a load per screen is most of what these tests cost. */
async function clippedControls(page: Page, also?: (path: string) => Promise<void>) {
  const found: string[] = [];
  for (const path of CLIP_PATHS) {
    await page.goto(path);
    await settled(page);
    await also?.(path);
    const bad = await page.evaluate(() => {
      const out: string[] = [];
      const width = document.documentElement.clientWidth;
      for (const el of document.querySelectorAll<HTMLElement>('main a, main button')) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || el.closest('[hidden], [aria-hidden="true"]')) continue;
        let clip = { left: 0, right: width };
        let scroller = false;
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
          const ox = getComputedStyle(p).overflowX;
          if (ox === 'auto' || ox === 'scroll') {
            scroller = true;
            break;
          }
          if (ox === 'hidden' || ox === 'clip') {
            const b = p.getBoundingClientRect();
            clip = { left: Math.max(clip.left, b.left), right: Math.min(clip.right, b.right) };
          }
        }
        if (!scroller && (r.left < clip.left - 1 || r.right > clip.right + 1))
          out.push(`${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') ?? el.textContent).trim().slice(0, 40)}"`);
      }
      return out;
    });
    found.push(...bad.map((b) => `${path}: ${b}`));
  }
  return found;
}

test('every button and link sits fully inside the screen and its card', async ({ page }) => {
  test.slow(); // every screen, on a loaded machine
  await guard(page);
  expect(await clippedControls(page)).toEqual([]);
});

// 320: the width WCAG's reflow (1.4.10) is defined at; a phone layout never scrolls sideways
const SIDEWAYS = new Set([320, 390]);
for (const width of [320, 360, 390, 768])
  test(`phone and tablet at ${width}: every button and link sits fully inside the screen and its card${
    SIDEWAYS.has(width) ? ', and nothing scrolls sideways' : ''
  } @phone`, async ({ page }, info) => {
    test.slow(); // every screen, on a loaded machine
    await guard(page);
    await page.setViewportSize({ width, height: 844 });
    const wide: string[] = [];
    const clipped = await clippedControls(page, async (path) => {
      if (!SIDEWAYS.has(width)) return;
      const by = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (by > 0) wide.push(`${path} at ${width}px: ${by}px too wide`);
      if (shots && width === 390 && SCREENS.includes(path)) await page.screenshot({ path: shotName(info, path), fullPage: true });
    });
    expect(clipped, `${width}px`).toEqual([]);
    expect(wide).toEqual([]);
  });

// every other screen in each, run side by side: an axe pass per screen made it the longest test
for (const half of [0, 1])
  test(`the main screens (${half + 1} of 2) have no serious or critical accessibility problems @phone`, async ({ page }) => {
    test.setTimeout(240_000); // an axe pass per screen, on a loaded machine
    await guard(page);
    const found: string[] = [];
    for (const path of SCREENS.filter((_, i) => i % 2 === half)) {
      // a fresh load: a #hash alone would switch tabs in place, drawn after goto returns, so nothing below waits for it
      await page.goto('about:blank');
      await page.goto(path);
      await settled(page);
      // cards and tabs fade in (data-starting-style: before the fade starts): a half-faded one would fail contrast;
      // looping marks (live lines, blinks) never end
      await page.waitForFunction(
        () =>
          !document.querySelector('[data-starting-style], [data-ending-style]') &&
          document
            .getAnimations()
            .every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity),
        undefined,
        { polling: 100 }, // not every frame: six browsers share the machine
      );
      const { violations } = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      for (const v of violations.filter((x) => x.impact === 'serious' || x.impact === 'critical'))
        found.push(
          `${path}: ${v.id} (${v.impact}) ${v.nodes
            .map((n) => n.target.join(' '))
            .slice(0, 3)
            .join(', ')}`,
        );
    }
    expect(found).toEqual([]);
  });

// A broken token silently turns pills and hovers colourless.
const PALETTE = {
  dark: {
    bg: 'rgb(15, 16, 18)',
    hover: 'rgb(38, 39, 44)',
    ok: 'rgb(79, 210, 122)',
    okSoft: 'rgb(17, 41, 26)',
  },
  light: {
    bg: 'rgb(242, 242, 240)',
    hover: 'rgb(236, 236, 233)',
    ok: 'rgb(23, 115, 58)',
    okSoft: 'rgb(224, 243, 230)',
  },
};
const schemeOf = (info: TestInfo) => (info.project.name.includes('dark') ? 'dark' : 'light');
const css = (l: Locator, prop: 'backgroundColor' | 'color') => l.evaluate((e, p) => getComputedStyle(e)[p], prop);

test('colour tokens resolve: pills, the active menu item and hovers are coloured', async ({ page }, info) => {
  await guard(page);
  await page.goto('/agents');
  await settled(page);
  const p = PALETTE[schemeOf(info)];
  const pill = page.getByText('Signed in', { exact: true }).first();
  expect(await css(pill, 'backgroundColor')).toBe(p.okSoft);
  expect(await css(pill, 'color')).toBe(p.ok);
  const menu = page.getByRole('complementary', { name: 'Main' });
  await expect(menu.getByRole('link', { name: 'All agents' })).toHaveAttribute('aria-current', 'page');
  const services = menu.getByRole('link', { name: 'Services' });
  await services.hover();
  await expect.poll(() => css(services, 'backgroundColor')).toBe(p.hover); // it eases in
});

test('the live board counts chats per agent and never shows what they are about @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/status');
  await settled(page);
  const board = page.locator('section', { has: page.getByRole('heading', { name: 'Your agents, now' }) });
  const admin = board.locator('[data-agent="admin"]');
  await expect(admin.getByText('working', { exact: true }).locator('..')).toContainText('2');
  await expect(admin.getByText('need you', { exact: true }).locator('..')).toContainText('1');
  for (const title of ['Migrate billing to the new API', 'Which region should staging use?', 'Fix the flaky login test'])
    await expect(page.getByText(title)).toHaveCount(0);
  await (await openSearch(page)).fill('billing');
  await expect(page.getByRole('option', { name: /Migrate billing/ })).toHaveCount(0);
});

test('search: Ctrl+K finds a page by a few letters and Enter goes there @one-theme', async ({ page }, info) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const field = await openSearch(page);
  await field.fill('helpr');
  const results = page.getByRole('listbox', { name: 'Results' });
  const first = results.getByRole('option').first();
  await expect(first).toContainText('Helper');
  await expect(results.getByRole('option', { name: /quarterly report/ })).toHaveCount(0); // scattered letters don't count
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_search.png` });
  await page.keyboard.press('Enter'); // the best match runs
  await expect(page).toHaveURL(/\/agents\/sara\/helper$/);
  await expect(results).toBeHidden();
  await page.keyboard.press('/');
  await expect(field).toBeFocused();
  await expect(results).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(results).toBeHidden();
});

test('search finds cases, people and settings, and keeps what you opened @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const field = await openSearch(page);
  const results = page.getByRole('listbox', { name: 'Results' });
  await field.fill('incident');
  await results.getByRole('option', { name: /Summarise the incident thread/ }).click();
  await expect(page).toHaveURL(/\/agents\/admin\/scout\/cases\/t2$/);
  await expect(results).toBeHidden(); // closed by the click: typing before then races the close
  await field.fill('routing');
  await expect(results.getByRole('option', { name: /Notifications & routing/ }).first()).toBeVisible();
  await field.fill('');
  // what you opened from search comes first next time
  await expect(results.getByRole('option').first()).toContainText('Summarise the incident thread');
});

/** A keyboard (or Safari's bar) over the foot: the visual viewport loses `px` at the bottom, the layout one doesn't. */
async function coverFoot(page: Page, px: number) {
  await page.evaluate((px) => {
    (window as unknown as { coverFoot: number }).coverFoot = px;
    visualViewport?.dispatchEvent(new Event('resize'));
  }, px);
}

async function fakeKeyboard(page: Page) {
  await page.addInitScript(() => {
    const real = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height');
    Object.defineProperty(VisualViewport.prototype, 'height', {
      get(this: VisualViewport) {
        return (real?.get?.call(this) as number) - ((window as unknown as { coverFoot?: number }).coverFoot ?? 0);
      },
    });
  });
}

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

test('phone search: the field sits on the keyboard, the results above it within the screen, nothing over either @phone', async ({
  page,
}, info) => {
  await guard(page);
  await fakeKeyboard(page);
  await page.goto('/');
  await settled(page);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const field = page.getByRole('combobox', { name: 'Search' });
  await expect(field).toBeFocused();
  await coverFoot(page, 336);
  await field.pressSequentially('ne');
  const results = page.getByRole('listbox', { name: 'Results' });
  await expect(results.getByRole('option').first()).toBeVisible();
  await expect(page.getByRole('tablist', { name: 'Sections' })).toBeHidden(); // steps aside, as iOS's does
  await page.waitForTimeout(600); // the field's spring
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_phone-search.png` });
  const at = await page.evaluate(() => {
    const box = (el: Element | null | undefined): Box | null => {
      if (!el) return null;
      const { top, bottom, left, right } = el.getBoundingClientRect();
      return { top, bottom, left, right };
    };
    const input = document.querySelector('input[role="combobox"]');
    const list = document.querySelector('[role="listbox"][aria-label="Results"]');
    const bar = input?.closest('[data-open]');
    // what is on top at points across the field and the results
    const mine = (x: number, y: number, own: Element | null | undefined) => {
      const hit = document.elementFromPoint(x, y);
      return !!own && !!hit && own.contains(hit);
    };
    const b = box(bar);
    const l = box(list);
    const glass = bar?.querySelector('.lg-glass');
    return {
      bar: b,
      list: l,
      input: box(input),
      seen: (visualViewport?.height ?? innerHeight) + (visualViewport?.offsetTop ?? 0),
      header: box(document.querySelector('header'))?.bottom ?? 0,
      // the field's glass under its text: rgb() is opaque, rgba() says how much
      tint: glass ? Number(/rgba\(.*,\s*([\d.]+)\)/.exec(getComputedStyle(glass).backgroundColor)?.[1] ?? 1) : 0,
      barOnTop: !!b && [0.2, 0.5, 0.8].every((f) => mine(b.left + (b.right - b.left) * f, (b.top + b.bottom) / 2, bar)),
      listOnTop: !!l && [0.1, 0.5, 0.9].every((f) => mine((l.left + l.right) / 2, l.top + (l.bottom - l.top) * f, list)),
    };
  });
  const { bar, list, input } = at;
  if (!bar || !list || !input) throw new Error(`the search field, its bar or its results are missing: ${JSON.stringify(at)}`);
  expect(bar.bottom).toBeLessThanOrEqual(at.seen); // on the keyboard, not under it
  expect(bar.bottom).toBeGreaterThan(at.seen - 40);
  expect(list.bottom).toBeLessThanOrEqual(bar.top); // the results end above the field
  expect(list.top).toBeGreaterThanOrEqual(at.header); // and below the top bar
  expect(input.right - input.left).toBeGreaterThan(150); // room to read what was typed
  expect(at.tint).toBeGreaterThanOrEqual(0.82); // the hub's floor behind muted text
  expect(at.barOnTop).toBe(true);
  expect(at.listOnTop).toBe(true);
  await expect(field).toHaveValue('ne');
  // Safari's bar back to compact, the keyboard gone: the field and the tab bar sit on what is left
  await coverFoot(page, 60);
  await page.getByRole('button', { name: 'Close search' }).click();
  const tabs = page.getByRole('tablist', { name: 'Sections' });
  await expect(tabs).toBeVisible();
  const tabsBottom = await tabs.evaluate((el) => el.getBoundingClientRect().bottom);
  const seen = await page.evaluate(() => visualViewport?.height ?? innerHeight);
  expect(tabsBottom).toBeLessThanOrEqual(seen);
});

test('phone tab bar: four sections along the foot, in a Safari tab too, with what waits on you; System in ••• @phone', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const tabs = page.getByRole('tablist', { name: 'Sections' });
  await expect(tabs.getByRole('tab')).toHaveCount(4);
  await expect(tabs.getByRole('tab', { name: /^Needs you/ })).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab', { name: 'Agents' }).click();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(tabs.getByRole('tab', { name: 'Agents' })).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab', { name: 'Docket' }).click();
  await expect(page).toHaveURL(/\/docket$/);
  await expect(tabs.getByRole('tab', { name: 'Docket' })).toHaveAttribute('aria-selected', 'true');
  // a 320 px phone: the icons alone, side by side, each tab still named
  await page.setViewportSize({ width: 320, height: 700 });
  const boxes = await Promise.all((await tabs.getByRole('tab').all()).map((t) => t.boundingBox()));
  for (const [i, b] of boxes.entries()) {
    expect(b && b.width > 0).toBe(true);
    const next = boxes[i + 1];
    if (b && next) expect(b.x + b.width).toBeLessThanOrEqual(next.x + 0.5);
  }
  await expect(tabs.getByRole('tab', { name: 'Companions' })).toBeVisible();
  // System, the machine's settings, opens from the bar's ••• menu; no tab stands for it
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: 'System' }).click();
  await expect(page).toHaveURL(/\/system$/);
  await expect(tabs.getByRole('tab', { selected: true })).toHaveCount(0);
});

test('reviews: an Overview count opens the list filtered to it, and a pull request opens its review @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/status');
  await settled(page);
  const reviews = page.locator('section', { has: page.getByRole('heading', { name: 'Pull request reviews' }) });
  await reviews.getByRole('link', { name: /Blocking/ }).click();
  await expect(page).toHaveURL(/\/agents\/admin\/scout\/pulls\?filter=blocking$/);
  const rows = page.getByTestId('pull');
  await expect(rows).toHaveCount(1);
  await page.getByRole('combobox', { name: 'Filter pull requests' }).click();
  await page.getByRole('option', { name: /^All/ }).click();
  await expect(rows).toHaveCount(4);
  await expect(page).not.toHaveURL(/filter=/);
  await rows
    .filter({ hasText: 'migratedAdditionsFor' })
    .getByRole('link', { name: /refactor\(api\)/ })
    .click();
  const view = page.getByRole('dialog');
  await expect(view).toContainText('Changes requested');
  await expect(view).toContainText('Revoked grants survive the migration');
  await expect(view.getByRole('link', { name: 'api/src/migrate/inputs.ts:80-88' })).toHaveAttribute('href', /#L80-L88$/);
  await expect(view).toContainText('QA partly verified');
  await expect(page).toHaveURL(/pr=15/);
  await page.keyboard.press('Escape');
  await expect(view).toHaveCount(0);
  await expect(page).not.toHaveURL(/pr=/);
});

test('pull requests: a batch of reviews shows how far along it is @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/agents/admin/scout#pulls');
  await settled(page);
  const batch = page.getByRole('region', { name: 'Review batch' });
  await expect(batch).toContainText('Reviewing 3 pull requests');
  await expect(batch).toContainText('1 of 3 done');
  await expect(page.getByTestId('pull').filter({ hasText: 'Bump the API client' })).toContainText('3 of 3');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('the theme toggle switches to the other look and is remembered', async ({ page }, info) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const system = schemeOf(info);
  const other = system === 'dark' ? 'light' : 'dark';
  expect(await bg()).toBe(PALETTE[system].bg);
  await page.getByRole('button', { name: 'More' }).click();
  const dark = page.getByRole('menuitemcheckbox', { name: 'Dark' });
  await expect(dark).toHaveAttribute('aria-checked', String(system === 'dark'));
  await dark.click();
  await expect.poll(bg).toBe(PALETTE[other].bg);
  await page.reload();
  await settled(page);
  expect(await bg()).toBe(PALETTE[other].bg);
  await page.getByRole('button', { name: 'More' }).click();
  await expect(page.getByRole('menuitemcheckbox', { name: 'Dark' })).toHaveAttribute('aria-checked', String(other === 'dark'));
});

test('secrets: search and filters narrow the list and live in the URL @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/secrets');
  await settled(page);
  const rows = page.locator('tbody tr');
  const total = await rows.count();
  await page.getByRole('searchbox', { name: 'Search secrets' }).fill('scout');
  await expect(rows).not.toHaveCount(total);
  for (const text of await rows.allInnerTexts()) expect(text.toLowerCase()).toContain('scout');
  await page.getByRole('searchbox', { name: 'Search secrets' }).fill('');
  // the cleared search is in the URL before a filter is picked
  await expect(rows).toHaveCount(total);
  await expect(page).not.toHaveURL(/[?&]q=/);
  await page
    .getByRole('radiogroup', { name: 'On change' })
    .getByRole('radio', { name: /^Read when used/ })
    .click();
  await expect(page).toHaveURL(/effect=read/);
  // the list re-renders a moment after the URL changes (router transition)
  await expect(rows).not.toHaveCount(total);
  const reads = await rows.count();
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThan(total);
  await page.reload();
  await settled(page);
  await expect(rows).toHaveCount(reads);
  await page.getByRole('searchbox', { name: 'Search secrets' }).fill('no-such-secret-anywhere');
  await expect(page.getByText('No secrets match')).toBeVisible();
});

test('secrets: every row has the same one-line actions and a ⋯ menu @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/secrets');
  await settled(page);
  const boxes = await page
    .locator('tbody tr td:last-child > div')
    .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
  expect(boxes.length).toBeGreaterThan(1);
  expect(new Set(boxes).size).toBe(1);
  await page
    .getByRole('button', { name: /^More for / })
    .first()
    .click();
  await expect(page.getByRole('menuitem', { name: /History/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Delete/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('secrets: actions stay usable on phones @phone', async ({ page }) => {
  await guard(page);
  await page.goto('/secrets');
  await settled(page);
  const rows = await page.locator('tbody tr').count();
  await expect(page.getByRole('button', { name: 'View', exact: true })).toHaveCount(rows);
  for (const view of await page.getByRole('button', { name: 'View', exact: true }).all()) {
    const box = await view.boundingBox();
    expect(box?.width).toBeGreaterThan(40);
  }
});

test('onboarding: sign-in steps, Finish, then Open T3 signs this browser in (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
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
  await expect(page.getByRole('heading', { name: 'Set up sara' })).toBeVisible();
  for (const step of ['Sign in to an AI', 'Connect your tools', 'GitHub'])
    await expect(page.getByRole('region', { name: step })).toBeVisible();
  await expect(page.getByRole('region', { name: /Sign in to an AI, done$/ })).toBeVisible();
  await page.getByRole('button', { name: 'Finish setup' }).click(); // intercepted: the agent keeps its state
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

test('pair the T3 app: a QR code and link, or why it cannot (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  let answer: Record<string, unknown> = {
    available: true,
    kind: 'app',
    url: 'https://admin-t3.example.com/pair#token=t',
    expires: new Date(Date.now() + 600_000).toISOString(),
    id: 'p',
  };
  await page.route(/\/api\/agents\/admin\/pair$/, (route) => route.fulfill({ json: { ok: true, message: answer } }));
  await page.goto('/agents/admin#devices');
  await settled(page);
  const devices = page.getByRole('region', { name: 'Devices' }).or(page.locator('section', { hasText: 'Pair the T3 app' }));
  await expect(devices.getByText('iPhone').first()).toBeVisible();
  await devices.getByPlaceholder('Device name, e.g. iPhone').fill('Laptop');
  await devices.getByRole('button', { name: 'Pair the T3 app' }).click();
  await expect(devices.getByRole('img', { name: 'Pairing code for the T3 app' })).toBeVisible();
  await expect(devices.getByText('https://admin-t3.example.com/pair#token=t')).toBeVisible();
  await expect(devices.getByText(/expires in/)).toBeVisible();
  answer = { available: false, reason: 'No pair_domain on this cluster.' };
  await devices.getByRole('button', { name: 'Done' }).click();
  await devices.getByPlaceholder('Device name, e.g. iPhone').fill('Laptop');
  await devices.getByRole('button', { name: 'Pair the T3 app' }).click();
  await expect(devices.getByText('No pair_domain on this cluster.')).toBeVisible();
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
  await page.goto('/');
  await settled(page);
  const menu = page.getByRole('complementary', { name: 'Main' });
  await expect(menu.getByRole('link', { name: /lab/ })).toBeVisible();
  await expect(menu.getByRole('link', { name: /admin/ })).toHaveCount(0);
  await expect(menu.getByRole('link', { name: 'Services' })).toHaveCount(0);
  await page.goto('/agents/sara/helper');
  await settled(page);
  await expect(page.getByText('Helper is not set up yet.')).toBeVisible();
  // the agent page lists its companions, one row each with its chat apps; adding an app is on Helper's Channels page
  await page.goto('/agents/sara');
  await settled(page);
  const companions = page.getByRole('list', { name: "sara's companions" });
  await expect(companions.getByRole('link')).toHaveCount(1);
  await expect(companions.getByRole('link', { name: /Helper/ })).toContainText('Telegram');
  await context.close();
});

test('an admin sees how someone else’s agent and companion are, never their insides @one-theme', async ({ browser }) => {
  const context = await browser.newContext({ extraHTTPHeaders: { 'X-Agentlab-User': 'admin@example.com' } });
  const page = await context.newPage();
  const errors = await guard(page);
  await page.goto('/agents/sara');
  await settled(page);
  await expect(page.getByRole('heading', { name: /sara/ }).first()).toBeVisible();
  for (const insides of [/Sign-ins/, /Pair/, /Set up/, /Add to/, /Web chat|Terminal|Files/])
    await expect(page.getByRole('main').getByRole('link', { name: insides })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Pair/ })).toHaveCount(0);
  await page.goto('/agents/sara/helper');
  await settled(page);
  await expect(page.getByText('Its work, cases, settings and logs are for its owner.')).toBeVisible();
  await expect(page.getByRole('tablist')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open the logs' })).toHaveCount(0);
  await expect(
    page.getByRole('navigation', { name: /sara and its companions/ }).getByRole('link', { name: 'Sign-ins' }),
  ).toHaveCount(0);
  expect(errors).toEqual([]);
  await context.close();
});

test('companion secrets can be set, never read back; logs show (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const sent: Record<string, unknown>[] = [];
  await page.route(/\/api\/companions\/scout\/secret$/, (route) => {
    sent.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  await page.goto('/agents/admin/scout#secrets');
  await settled(page);
  // its GitHub group (its chat apps' tokens are its channels'), folded while nothing in it is missing
  const secrets = page.getByRole('region', { name: 'GitHub · pull request reviews' });
  await expect(secrets).toContainText('All set');
  await secrets.getByRole('button', { name: /^Show/ }).click();
  await expect(secrets.getByText('Set', { exact: true }).first()).toBeVisible();
  await secrets.getByRole('button', { name: 'Set', exact: true }).first().click();
  await secrets.locator('input[type="password"]').fill('123456');
  await secrets.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ file: 'github-app-id.txt', value: '123456' });
  await page.goto('/agents/admin/scout#logs');
  await settled(page);
  await expect(page.locator('pre[data-logs]')).toContainText('connected to Slack');
});
