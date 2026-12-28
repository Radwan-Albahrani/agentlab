import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import {
  asksAll,
  atRest,
  fakeKeyboard,
  guard,
  isPhone,
  keyboard,
  settled,
  shotName,
  shots,
  toast,
} from '#tests/web/support/e2e.ts';

// the widths the owner's screenshots are looked at in: desktop, an iPhone and the narrowest phone
const WIDTHS = [
  [1440, 900],
  [390, 844],
  [320, 640],
] as const;

async function look(page: Page, info: TestInfo, state: string, sheet?: Locator) {
  if (!shots) return;
  const was = page.viewportSize();
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    if (sheet) await atRest(sheet);
    await page.screenshot({ path: shotName(info, `/chat-cleanup-${state}-${width}`), fullPage: !sheet });
  }
  if (was) await page.setViewportSize(was);
}

const ROWS = ['Helpers', 'Reviews', 'PR watches', 'Companion tasks', 'Board runs', 'Other', 'Your own'];

const saved = (page: Page) =>
  page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/chat-cleanup') && r.ok());

// Chat cleanup: everything is kept until the owner says otherwise, a saved choice stays after a reload, a refused one
// goes back, and days out of range can't be saved.

test('chat cleanup: all kept at first, a kind set to delete stays, and a refused change goes back', async ({
  page,
}, info) => {
  const errors = await guard(page);
  await page.goto('/agents/admin');
  await settled(page);
  const main = page.getByRole('main');
  const entry = main.getByRole('link', { name: /Chat cleanup/ });
  await expect(entry).toContainText('Off');
  await look(page, info, 'agent');
  await entry.click();
  await expect(page.locator('main h1')).toHaveText('Chat cleanup');
  await settled(page);
  const row = (title: string) => main.getByRole('button', { name: new RegExp(`^${title}`) });
  for (const title of ROWS) await expect(row(title)).toContainText('Keep');
  await expect(main.getByRole('switch', { name: 'Compaction copies' })).not.toBeChecked();
  await expect(row('Session files')).toContainText('Off');
  await look(page, info, 'keep');

  await row('Helpers').click();
  const sheet = page.getByRole('dialog', { name: 'Helpers', exact: true });
  const save = sheet.getByRole('button', { name: 'Save' });
  const days = sheet.getByRole('spinbutton', { name: 'Quiet days, days' });
  await expect(save).toBeDisabled();
  await expect(days).toHaveCount(0);
  await look(page, info, 'sheet-keep', sheet);
  await sheet.getByRole('radio', { name: 'Archive' }).click();
  await expect(days).toHaveValue('7');
  await expect(sheet.getByText('are archived at the next cleanup')).toBeVisible();
  await look(page, info, 'sheet-archive', sheet);
  await sheet.getByRole('radio', { name: 'Delete' }).click();
  await expect(sheet.getByText('This can’t be undone.')).toBeVisible();
  for (const bad of ['0', '366', '']) {
    await days.fill(bad);
    await expect(save).toBeDisabled();
    await expect(sheet.getByText('A whole number of days from 1 to 365.')).toBeVisible();
  }
  await look(page, info, 'sheet-bad-days', sheet);
  await days.fill('10');
  await expect(sheet.getByText('Chats quiet for more than 10 days are deleted')).toBeVisible();
  await look(page, info, 'sheet-delete', sheet);
  let answered = saved(page);
  await save.click();
  await answered;
  await page.reload();
  await settled(page);
  await expect(row('Helpers')).toContainText('Delete, 10 days');
  await expect(row('Reviews')).toContainText('Keep');

  await row('Your own').click();
  const mine = page.getByRole('dialog', { name: 'Your own', exact: true });
  await mine.getByRole('radio', { name: 'Delete' }).click();
  await mine.getByRole('radio', { name: '90' }).click();
  await expect(mine.getByText('These are your own chats.')).toBeVisible();
  await look(page, info, 'sheet-own', mine);
  await mine.getByRole('button', { name: 'Cancel' }).click();
  await expect(row('Your own')).toContainText('Keep');

  await row('Session files').click();
  const files = page.getByRole('dialog', { name: 'Session files', exact: true });
  await files.getByRole('switch', { name: 'Remove old files' }).click();
  await look(page, info, 'sheet-files', files);
  answered = saved(page);
  await files.getByRole('button', { name: 'Save' }).click();
  await answered;
  await expect(row('Session files')).toContainText('On');
  await look(page, info, 'set');

  await page.route(/\/api\/agents\/admin\/chat-cleanup$/, (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 400, json: { error: 'The agent did not answer.' } })
      : route.continue(),
  );
  const copies = main.getByRole('switch', { name: 'Compaction copies' });
  await copies.click();
  await expect(toast(page, 'The agent did not answer.')).toBeVisible();
  await expect(copies).not.toBeChecked();
  await page.unroute(/\/api\/agents\/admin\/chat-cleanup$/);

  await page.goto('/agents/admin');
  await settled(page);
  await expect(entry).toContainText('1 kind of chat');
  await look(page, info, 'agent-on');

  // left as found, the suggested days too: the other theme's run starts from everything kept
  await entry.click();
  await row('Helpers').click();
  await days.fill('7');
  await sheet.getByRole('radio', { name: 'Keep' }).click();
  answered = saved(page);
  await save.click();
  await answered;
  await expect(row('Helpers')).toContainText('Keep');
  await row('Session files').click();
  await files.getByRole('switch', { name: 'Remove old files' }).click();
  answered = saved(page);
  await files.getByRole('button', { name: 'Save' }).click();
  await answered;
  await expect(row('Session files')).toContainText('Off');
  expect(errors.filter((e) => !e.includes('400'))).toEqual([]);
});

test('chat cleanup on a phone: the days field and Save stay above the keyboard @phone @keyboard', async ({
  page,
}, info) => {
  test.skip(!isPhone(info));

  const errors = await guard(page);
  await fakeKeyboard(page);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/agents/admin/cleanup');
  await settled(page);
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Reviews/ })
    .tap();
  const sheet = page.getByRole('dialog', { name: 'Reviews', exact: true });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('radio', { name: 'Delete' }).tap();
  const days = sheet.getByRole('spinbutton', { name: 'Quiet days, days' });
  await days.fill('45');
  await days.focus();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 700 });
    await keyboard(page, 300);
    const bottom = async (part: Locator) => {
      const box = await part.boundingBox();
      return (box?.y ?? 0) + (box?.height ?? 0);
    };
    await expect.poll(() => bottom(sheet)).toBeLessThanOrEqual(400);
    await atRest(sheet);
    for (const part of [days, sheet.getByRole('button', { name: 'Save' })]) {
      expect((await part.boundingBox())?.y).toBeGreaterThanOrEqual(0);
      expect(await bottom(part)).toBeLessThanOrEqual(400);
    }
    if (shots) await page.screenshot({ path: shotName(info, `/chat-cleanup-sheet-keyboard-${width}`) });
  }
  expect(errors).toEqual([]);
});

test('chat cleanup of an agent that does not answer says so (intercepted)', async ({ page }, info) => {
  await guard(page);
  await asksAll(page);
  await page.route(/\/api\/agents\/admin\/chat-cleanup$/, (route) =>
    route.fulfill({ status: 502, json: { error: 'The agent is not reachable.' } }),
  );
  await page.goto('/agents/admin/cleanup');
  const main = page.getByRole('main');
  await expect(main.getByText('Can’t reach this agent')).toBeVisible({ timeout: 30_000 });
  await expect(main.getByRole('button', { name: /^Helpers/ })).toHaveCount(0);
  await look(page, info, 'unreachable');
});
