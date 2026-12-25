import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { asksAll, guard, settled, shotName, shots, toast } from '#tests/web/support/e2e.ts';

// the widths the owner's screenshots are looked at in: desktop, an iPhone and the narrowest phone
const WIDTHS = [
  [1440, 900],
  [390, 844],
  [320, 640],
] as const;

async function look(page: Page, info: TestInfo, state: string) {
  if (!shots) return;
  const was = page.viewportSize();
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: shotName(info, `/chat-cleanup-${state}-${width}`), fullPage: true });
  }
  if (was) await page.setViewportSize(was);
}

const SWITCHES = [
  'Helper chats',
  'Review chats',
  'Other agentlab chats',
  'Your own chats',
  'Compaction copies',
  'Old session files',
];

// Chat cleanup: every switch is off until the owner turns it on, a turned one stays after a reload, a refused one goes back.

test('chat cleanup: off at first, a switch turned on stays, and a refused one goes back', async ({ page }, info) => {
  const errors = await guard(page);
  await page.goto('/agents/admin');
  await settled(page);
  const main = page.getByRole('main');
  const row = main.getByRole('link', { name: /Chat cleanup/ });
  await expect(row).toContainText('Off');
  await look(page, info, 'agent');
  await row.click();
  await expect(page.locator('main h1')).toHaveText('Chat cleanup');
  await settled(page);
  for (const name of SWITCHES) await expect(main.getByRole('switch', { name })).not.toBeChecked();
  await look(page, info, 'off');

  // two taps one right after the other: both are kept
  const [own, helpers] = [
    main.getByRole('switch', { name: 'Your own chats' }),
    main.getByRole('switch', { name: 'Helper chats' }),
  ];
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.request().postData()?.includes('"own":true') === true,
  );
  await helpers.click();
  await own.click();
  await saved;
  await page.reload();
  await settled(page);
  await expect(helpers).toBeChecked();
  await expect(own).toBeChecked();
  await look(page, info, 'on');

  await page.route(/\/api\/agents\/admin\/chat-cleanup$/, (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 400, json: { error: 'The agent did not answer.' } })
      : route.continue(),
  );
  const files = main.getByRole('switch', { name: 'Old session files' });
  await files.click();
  await expect(toast(page, 'The agent did not answer.')).toBeVisible();
  await expect(files).not.toBeChecked();
  await look(page, info, 'refused');
  await page.unroute(/\/api\/agents\/admin\/chat-cleanup$/);

  await page.goto('/agents/admin');
  await settled(page);
  await expect(row).toContainText('2 on');
  await look(page, info, 'agent-on');

  // left as found: the other theme's run starts from off
  await row.click();
  await helpers.click();
  const off = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.request().postData()?.includes('"own":false') === true,
  );
  await own.click();
  await off;

  await page.goto('/cleanup');
  await settled(page);
  await look(page, info, 'admin-page');
  expect(errors.filter((e) => !e.includes('400'))).toEqual([]);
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
  await expect(main.getByRole('switch')).toHaveCount(0);
  await look(page, info, 'unreachable');
});
