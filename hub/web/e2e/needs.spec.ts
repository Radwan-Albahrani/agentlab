import { expect, test, type Page } from '@playwright/test';
import { group, guard, menuItem, settled, toast } from './support';

// a handler passing a request through to the hub may still run as the test ends: let it finish before the page goes
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));

// Needs you: one inbox across companions. Decisions are decided in place (with keys on a desktop), put off for later,
// approved together; the rest open where they are handled.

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

async function snoozes(page: Page) {
  const asked: Record<string, unknown>[] = [];
  await page.route(/\/api\/inbox\/snooze$/, (route) => {
    asked.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { ok: true, message: 'Put off for later.' } });
  });
  return asked;
}

/** The overview as the hub sends it, without its PR watches' asks (agents.spec has those), changed by `edit`. */
async function overviewWith(page: Page, edit: (d: Record<string, unknown>) => void) {
  await page.route(/\/api\/overview$/, async (route) => {
    const res = await route.fetch();
    const d = (await res.json()) as Record<string, unknown>;
    d.needs = (d.needs as Need[] | undefined)?.filter((n) => !n.to?.endsWith('#watches'));
    edit(d);
    await route.fulfill({ response: res, json: d });
  });
}

test.beforeEach(({ page }) => overviewWith(page, () => undefined));

interface Need {
  to?: string;
  decisions?: { id: string; who: string; title: string }[];
}

const decisionsList = (page: Page) => page.getByRole('main').getByRole('group', { name: 'Decisions' });

test('needs you: what is working, what to decide, what else waits and what is worth a look; each row opens @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByText('6 things waiting')).toBeVisible();
  const working = main.getByRole('group', { name: 'Working now' });
  await expect(working.getByRole('link', { name: /^ENG-5 Rate-limit the public API/ })).toHaveAttribute('href', '/docket/ENG-5');
  await expect(working.getByRole('link', { name: /^admin\b/ })).toHaveAttribute('href', '/agents/admin');
  const asks = decisionsList(page).getByRole('listitem');
  // what keeps someone waiting, oldest first: Sara's post, then Omar's request
  await expect(asks.nth(0)).toContainText('Post this?');
  await expect(asks.nth(0)).toContainText('For Sara');
  await expect(asks.nth(1)).toContainText('Omar asks');
  const also = main.getByRole('group', { name: 'Also waiting' });
  await expect(also.getByRole('link', { name: /disk 83% full/ })).toHaveAttribute('href', '/storage');
  await also.getByRole('link', { name: /^Approve a change: Draft the release notes/ }).click();
  await expect(page).toHaveURL(/\/companions\/scout$/);
  await page.goBack();
  await settled(page);
  await expect(group(page, 'Worth a look').getByRole('link', { name: /new on Docket for you/ })).toHaveAttribute(
    'href',
    '/docket?inbox=1',
  );
});

test('decide on a desktop: Send holds with an Undo, and keys move, send and decline (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await decisions(page);
  await page.goto('/');
  await settled(page);
  const card = decisionsList(page).getByRole('region', { name: /^Post this\?/ });
  await expect(card).toContainText('Postmortem summary');
  await card.getByRole('button', { name: 'Post it' }).click();
  await expect.poll(() => asked).toEqual([{ what: 'decide', body: { id: 'item|t2|4', approve: true } }]);
  const held = toast(page, 'Post it');
  await held.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => asked.at(-1)).toEqual({ what: 'undo', body: { id: 'item|t2|4' } });
  // undone, it waits again where it was
  await expect(
    decisionsList(page)
      .getByRole('region', { name: /^Post this\?/ })
      .getByRole('button', { name: 'Post it' }),
  ).toBeEnabled();
  // J moves to the next decision, D declines it at once: a no needs no hold
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('j');
  const omar = decisionsList(page).getByRole('region', { name: /^Omar asks/ });
  await expect(omar).toBeVisible();
  await expect(omar).toContainText('rotate the staging database password');
  await page.keyboard.press('d');
  await expect.poll(() => asked.at(-1)).toEqual({ what: 'decide', body: { id: 'ask|C0REQ:7.1', approve: false } });
});

test('decide: Change… sends one line back to the companion (intercepted) @phone @one-theme', async ({ page }) => {
  await guard(page);
  const asked = await decisions(page);
  await page.goto('/');
  await settled(page);
  const card = page.getByRole('main').getByRole('region', { name: /^Post this\?/ });
  await card.getByRole('button', { name: 'Change…' }).click();
  await card.getByRole('textbox', { name: 'What to change' }).fill('Say 09:40 UTC');
  await card.getByRole('button', { name: 'Send change' }).click();
  await expect.poll(() => asked).toEqual([{ what: 'change', body: { id: 'item|t2|4', text: 'Say 09:40 UTC' } }]);
  // a request from a person takes no change: only yes or no
  await expect(
    page
      .getByRole('main')
      .getByRole('region', { name: /^Omar asks/ })
      .getByRole('button', { name: 'Change…' }),
  ).toHaveCount(0);
});

test('a link to a decision (a push) opens on it, even when it was put off @one-theme', async ({ page }) => {
  await guard(page);
  await overviewWith(page, (d) => {
    d.snoozed = { 'scout/ask|C0REQ:7.1': Date.now() / 1000 + 3600 };
  });
  await page.goto('/?decision=scout%2Fask%7CC0REQ%3A7.1');
  await settled(page);
  await expect(decisionsList(page).getByRole('region', { name: /^Omar asks/ })).toBeVisible();
});

test('a link to a decision opens on it on a phone: its card comes first @phone @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/?decision=scout%2Fask%7CC0REQ%3A7.1');
  await settled(page);
  await expect(page.getByRole('main').getByRole('region').first()).toHaveAccessibleName(/^Omar asks/);
});

test('later: a desktop row is put off by its Later button, with an Undo; never answered (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await snoozes(page);
  const decided = await decisions(page);
  await page.goto('/');
  await settled(page);
  const row = decisionsList(page).getByRole('listitem').filter({ hasText: 'Omar asks' });
  // under the row, shown on hover
  await row.hover();
  await row.getByRole('button', { name: 'Later', exact: true }).click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toMatchObject({ key: 'scout/ask|C0REQ:7.1' });
  expect(asked[0]?.until).toBeGreaterThan(Date.now() / 1000);
  expect(decided).toEqual([]);
  await toast(page, /^Moved to/)
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect.poll(() => asked.at(-1)).toEqual({ key: 'scout/ask|C0REQ:7.1', until: 0 });
});

test('later: on a phone a card is put off from its ••• menu, and a swipe left on a row only ever snoozes (intercepted) @phone @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await snoozes(page);
  const decided = await decisions(page);
  await page.goto('/');
  await settled(page);
  await page.getByRole('main').getByRole('button', { name: 'More for Omar asks' }).click();
  await menuItem(page, /^Later:/)
    .first()
    .click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toMatchObject({ key: 'scout/ask|C0REQ:7.1' });
  // a row of Also waiting, swiped left by a finger
  const row = page
    .getByRole('main')
    .getByRole('group', { name: 'Also waiting' })
    .getByRole('link', { name: /disk 83% full/ });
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
  await expect.poll(() => asked.length).toBe(2);
  expect(decided).toEqual([]);
  await expect(page).toHaveURL(/\/$/); // the drag was no tap
});

test('later: a row put off sits under Later with when it comes back, and Back now returns it (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await snoozes(page);
  await overviewWith(page, (d) => {
    d.snoozed = { 'scout/ask|C0REQ:7.1': Date.now() / 1000 + 3600 };
  });
  await page.goto('/');
  await settled(page);
  const main = page.getByRole('main');
  await expect(decisionsList(page).getByRole('listitem')).toHaveCount(1);
  await main.getByText('Later · 1').click();
  const back = main.getByRole('listitem').filter({ hasText: 'Omar asks' });
  await expect(back).toContainText('back ');
  await back.getByRole('button', { name: 'Back now' }).click();
  await expect.poll(() => asked).toEqual([{ key: 'scout/ask|C0REQ:7.1', until: 0 }]);
});

test('approve all from one person: a confirm lists what goes, then each is approved with one Undo (intercepted) @one-theme', async ({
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
  await page.getByRole('button', { name: 'Approve all 2 from Omar…' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Approve all 2 from Omar?' });
  await expect(confirm).toContainText('Omar asks again');
  expect(asked).toEqual([]); // nothing before the confirm
  await confirm.getByRole('button', { name: 'Approve all 2 from Omar' }).click();
  await expect
    .poll(() => asked.map((a) => a.body))
    .toEqual([
      { id: 'ask|C0REQ:7.1', approve: true },
      { id: 'ask|C0REQ:7.2', approve: true },
    ]);
  await toast(page, 'Approved 2 from Omar').getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => asked.filter((a) => a.what === 'undo').length).toBe(2);
});

test('all caught up: nothing waiting says so @one-theme', async ({ page }) => {
  await guard(page);
  await overviewWith(page, (d) => {
    d.needs = [];
  });
  await page.goto('/');
  await settled(page);
  await expect(page.getByRole('main').getByText("You're all caught up")).toBeVisible();
});
