import { expect, test, type Page } from '@playwright/test';
import {
  fakeKeyboard,
  group,
  guard,
  isPhone,
  keyboard,
  settled,
  shotName,
  shots,
  still,
} from '#tests/web/support/e2e.ts';

// People: who your companions can reach across your chat apps, joined by the channels service. The service answers
// from a fixture here (route-mocked); every person is made up.

// a handler passing a request through to the hub may still run as the test ends: let it finish before the page goes
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));

const identity = (app: string, id: string, name: string, more: object = {}) => ({
  channel: `me-${app}`,
  app,
  id,
  name,
  handle: '',
  phone: '',
  link: '',
  lastMs: 0,
  gone: false,
  ...more,
});
const person = (id: string, name: string, apps: object[]) => ({ id, name, apps });

const RAMI = person('p0000000000a1', 'Rami Haddad', [
  identity('slack', 'U1', 'Rami Haddad', { link: 'phone', handle: 'rami', lastMs: Date.now() - 3_600_000 }),
  identity('whatsapp', '491700000001@s.whatsapp.net', 'Ram gym', { link: 'phone', phone: '+49 170 0000001' }),
]);
const LENA = person('p0000000000a2', 'Lena Park', [
  identity('slack', 'U2', 'Lena Park', { link: 'name' }),
  identity('telegram', '77', 'Lena', { link: 'name', handle: 'lena_p' }),
]);
const KAI = person('p0000000000a3', 'Kai Berg', [identity('whatsapp', '491700000003@s.whatsapp.net', 'Kai Berg')]);
const KAI_SLACK = person('p0000000000a4', 'Kai B.', [identity('slack', 'U4', 'Kai B.')]);
const NOOR = person('p0000000000a5', 'محمد الخليل', [
  identity('whatsapp', '491700000005@s.whatsapp.net', 'محمد الخليل', { link: 'owner' }),
  identity('slack', 'U5', 'Mohamed Al-Khalil', { link: 'owner' }),
]);

const FULL = {
  person: 'admin@example.com',
  reachable: true,
  people: [KAI, KAI_SLACK, LENA, NOOR, RAMI],
  suggestions: [{ key: `${KAI.id}:${KAI_SLACK.id}`, a: KAI, b: KAI_SLACK, reason: 'partial' }],
  ambiguous: 1,
};
const EMPTY = { person: 'admin@example.com', reachable: true, people: [], suggestions: [], ambiguous: 0 };

/** The channels service's people, answering from `list`; what the page asks it to do lands in the returned list. */
async function people(page: Page, list: object = FULL) {
  const asked: Record<string, unknown>[] = [];
  await page.route(/\/api\/people$/, (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: list });
    asked.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  return asked;
}

test('people: each person with their apps, how they were joined, and a search @one-theme', async ({ page }, info) => {
  const errors = await guard(page);
  await people(page);
  await page.goto('/people');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByRole('radio', { name: 'People' })).toBeChecked();
  const list = group(page, /^\d+ (people|person)$/);
  await expect(list.getByRole('button', { name: /^Rami Haddad/ })).toContainText('Same phone number');
  await expect(list.getByRole('button', { name: /^Kai Berg/ })).toContainText('WhatsApp');
  await expect(list.getByRole('button', { name: /^Lena Park/ })).toContainText('Same name');
  await expect(list.getByRole('button', { name: /^محمد الخليل/ })).toContainText('Linked by you');
  await expect(list.getByRole('button', { name: /^Kai Berg/ })).not.toContainText('Same');
  await expect(main.getByText('1 name is shared by more than one person on one app.')).toBeVisible();
  // the default order: people on more than one app or talked with lately first (Rami, most recent), then by name
  await expect(list.getByRole('button')).toHaveText([/Rami Haddad/, /Lena Park/, /محمد الخليل/, /Kai B\./, /Kai Berg/]);
  if (shots) await page.screenshot({ path: shotName(info, '/people'), fullPage: true });
  const search = main.getByRole('searchbox', { name: 'Search people' });
  await search.fill('telegram');
  await expect(list.getByRole('button')).toHaveCount(1);
  await search.fill('0000001'); // a number
  await expect(list.getByRole('button', { name: /^Rami Haddad/ })).toBeVisible();
  await expect(list.getByRole('button')).toHaveCount(1);
  await search.fill('nobody at all');
  await expect(main.getByText('No one matches')).toBeVisible();
  if (shots) await page.screenshot({ path: shotName(info, '/people#no-match'), fullPage: true });
  expect(errors).toEqual([]);
});

test('people: a suggestion is confirmed in one tap, or turned down (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const asked = await people(page);
  await page.goto('/people');
  await settled(page);
  const suggestions = group(page, /^Might be the same person/);
  const row = suggestions.getByRole('listitem').filter({ hasText: 'Kai Berg and Kai B.' });
  await expect(row).toContainText('Similar name');
  await row.getByRole('button', { name: 'Merge' }).click();
  await expect.poll(() => asked).toEqual([{ do: 'merge', a: KAI.id, b: KAI_SLACK.id }]);
  await row.getByRole('button', { name: /actions$/ }).click();
  await page.getByRole('menuitem', { name: 'Not the same person' }).click();
  await expect.poll(() => asked.at(-1)).toEqual({ do: 'dismiss', a: KAI.id, b: KAI_SLACK.id });
});

test('people: a person opens with their apps; unlink, merge and split are asked of the service (intercepted) @one-theme', async ({
  page,
}, info) => {
  const errors = await guard(page);
  const asked = await people(page);
  await page.goto('/people');
  await settled(page);
  await group(page, /^5 people/)
    .getByRole('button', { name: /^Rami Haddad/ })
    .click();
  const sheet = page.getByRole('dialog', { name: 'Rami Haddad', exact: true });
  await expect(sheet).toContainText('Ram gym');
  await expect(sheet).toContainText('WhatsApp · +49 ••• 001'); // the number is only partly shown
  await expect(sheet).not.toContainText('0000001');
  await expect(sheet).toContainText('Slack · @rami');
  await expect(sheet.getByText('Linked by the same phone number')).toHaveCount(1); // said once, not on each row
  await expect(sheet.getByRole('listitem').filter({ hasText: 'Ram gym' })).not.toContainText('Same phone number');
  if (shots) {
    await still(sheet);
    await page.screenshot({ path: shotName(info, '/people#person') });
  }
  await sheet.getByRole('button', { name: /^Ram gym on WhatsApp: actions$/ }).click();
  await page.getByRole('menuitem', { name: 'Not this person' }).click();
  await expect.poll(() => asked).toEqual([{ do: 'unlink', channel: 'me-whatsapp', id: '491700000001@s.whatsapp.net' }]);
  await sheet.getByRole('button', { name: /^Merge with/ }).click();
  const pick = page.getByRole('dialog', { name: 'Merge Rami Haddad with' });
  await pick.getByRole('button', { name: /^Kai Berg/ }).click();
  await expect.poll(() => asked.at(-1)).toEqual({ do: 'merge', a: RAMI.id, b: KAI.id });
  await expect(sheet).toBeHidden(); // done: the sheet closes
  await group(page, /^\d+ (people|person)$/)
    .getByRole('button', { name: /^Rami Haddad/ })
    .click();
  await page
    .getByRole('dialog', { name: 'Rami Haddad', exact: true })
    .getByRole('button', { name: 'Split apart' })
    .click();
  const confirm = page.getByRole('alertdialog', { name: 'Split Rami Haddad?' });
  await confirm.getByRole('button', { name: 'Split' }).click();
  await expect.poll(() => asked.at(-1)).toEqual({ do: 'split', person: RAMI.id });
  expect(errors).toEqual([]);
});

test('people: none yet says the list fills itself from the connected apps @one-theme', async ({ page }, info) => {
  const errors = await guard(page);
  await people(page, EMPTY);
  await page.goto('/people');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByText('No people yet')).toBeVisible();
  await expect(main.getByText('fills itself from the chat apps you connect')).toBeVisible();
  await expect(main.getByRole('link', { name: 'Open channels' })).toHaveAttribute('href', '/channels');
  if (shots) await page.screenshot({ path: shotName(info, '/people#empty'), fullPage: true });
  expect(errors).toEqual([]);
});

test('people: the service not answering is said, with the list kept out @one-theme', async ({ page }) => {
  await guard(page);
  await people(page, { ...EMPTY, reachable: false });
  await page.goto('/people');
  await settled(page);
  await expect(page.getByRole('main').getByText('Your channels service isn’t answering')).toBeVisible();
});

for (const width of [320, 390]) {
  test(`people on a phone at ${width}: the list fits, and the search rides the keyboard @phone @keyboard`, async ({
    page,
  }, info) => {
    test.skip(!isPhone(info));
    const errors = await guard(page);
    await fakeKeyboard(page);
    await people(page);
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/people');
    await settled(page);
    const main = page.getByRole('main');
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(sideways).toBeLessThanOrEqual(0);
    // no person's line is cut short: their name and how they were joined are all there
    const list = group(page, /^\d+ (people|person)$/);
    const cut = await list.evaluate((root) =>
      [...root.querySelectorAll<HTMLElement>('*')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible')
        .map((el) => el.textContent),
    );
    expect(cut).toEqual([]);
    if (shots) await page.screenshot({ path: shotName(info, `/people#phone-${width}`), fullPage: true });
    const search = main.getByRole('searchbox', { name: 'Search people' });
    await search.focus();
    await keyboard(page, 300);
    await search.fill('rami');
    const box = await search.boundingBox();
    expect((box?.y ?? Infinity) + (box?.height ?? 0)).toBeLessThanOrEqual(700 - 300);
    await expect(group(page, /^1 person/).getByRole('button', { name: /^Rami Haddad/ })).toBeVisible();
    if (shots) await page.screenshot({ path: shotName(info, `/people#keyboard-${width}`) });
    expect(errors).toEqual([]);
  });

  test(`people on a phone at ${width}: a person's sheet and the empty list fit @phone`, async ({ page }, info) => {
    test.skip(!isPhone(info));
    const errors = await guard(page);
    await people(page);
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/people');
    await settled(page);
    await group(page, /^5 people/)
      .getByRole('button', { name: /^Rami Haddad/ })
      .tap();
    const sheet = page.getByRole('dialog', { name: 'Rami Haddad', exact: true });
    await expect(sheet).toContainText('Ram gym');
    await still(sheet);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    // nothing in the sheet is cut short: no text is wider than the room it has
    const cut = await sheet.evaluate((root) =>
      [...root.querySelectorAll<HTMLElement>('*')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible')
        .map((el) => el.textContent),
    );
    expect(cut).toEqual([]);
    if (shots) await page.screenshot({ path: shotName(info, `/people#person-${width}`) });
    await page.unrouteAll({ behavior: 'wait' });
    await people(page, EMPTY);
    await page.goto('/people');
    await settled(page);
    await expect(page.getByRole('main').getByText('No people yet')).toBeVisible();
    if (shots) await page.screenshot({ path: shotName(info, `/people#empty-${width}`), fullPage: true });
    expect(errors).toEqual([]);
  });
}

// 2,500 made-up people, almost all WhatsApp contacts, like a real address book
const FIRST = ['Aya', 'Bader', 'Cem', 'Dina', 'Eli', 'Farah', 'Gus', 'Hana', 'Ivo', 'Jun'];
const LAST = ['Alder', 'Birch', 'Cedar', 'Dune', 'Elm', 'Fern', 'Glen', 'Heath', 'Iris', 'Juniper'];
const BIG = {
  ...FULL,
  people: [
    RAMI,
    LENA,
    ...Array.from({ length: 2495 }, (_, i) => {
      const name = `${FIRST[i % 10]} ${LAST[Math.floor(i / 10) % 10]} ${i}`;
      return person(`p${String(i).padStart(12, '0')}`, name, [
        identity('whatsapp', `4915100${String(i).padStart(5, '0')}@s.whatsapp.net`, name, {
          phone: `+4915100${String(i).padStart(5, '0')}`,
        }),
      ]);
    }),
  ],
  suggestions: [],
  ambiguous: 0,
};

for (const width of [320, 390]) {
  test(`people on a phone at ${width}: 2,500 people are paged, and a search answers at once @phone`, async ({
    page,
  }, info) => {
    test.skip(!isPhone(info));
    const errors = await guard(page);
    await people(page, BIG);
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/people');
    await settled(page);
    const main = page.getByRole('main');
    const list = group(page, '2497 people');
    await expect(list).toBeVisible();
    // linked people first, the rest drawn a page at a time
    await expect(list.getByRole('button').first()).toContainText('Rami Haddad');
    await expect(list.getByRole('button')).toHaveCount(101); // 100 people and the "Show more" row
    const more = list.getByRole('button', { name: /^Show 100 more/ });
    await expect(more).toContainText('2397 not shown');
    if (shots) await page.screenshot({ path: shotName(info, `/people#big-${width}`) });
    await more.tap();
    await expect(list.getByRole('button')).toHaveCount(201);
    // a search looks through all of them, not the ones drawn
    const search = main.getByRole('searchbox', { name: 'Search people' });
    await search.fill('juniper 2494');
    await expect(group(page, /^1 person$/).getByRole('button', { name: /^Eli Juniper 2494/ })).toBeVisible();
    await search.fill('0000');
    await expect(group(page, /^\d+ people$/).getByRole('button')).toHaveCount(101);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });
}
