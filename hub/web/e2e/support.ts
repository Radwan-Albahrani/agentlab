import { expect, type Page, type TestInfo } from '@playwright/test';

// What every browser test shares: the screens, the guard that keeps writes off the fixture hub, and waiting for a page.

export const SCREENS = [
  '/',
  '/agents',
  '/agents/admin',
  '/agents/admin/accounts',
  '/agents/sara/onboarding',
  '/companions',
  '/companions/scout',
  '/companions/scout/cases',
  '/companions/scout/history',
  '/companions/scout/sent',
  '/companions/scout/polls',
  '/companions/scout/pulls',
  '/companions/scout/settings',
  '/companions/scout/settings/channels',
  '/companions/scout/settings/routing',
  '/companions/scout/settings/instructions',
  '/companions/scout/settings/diagnostics',
  '/companions/scout/channels/slack',
  '/companions/helper',
  '/channels',
  '/system',
  '/services',
  '/config',
  '/config/agentlab-core',
  '/storage',
  '/cleanup',
  '/secrets',
  '/notifications',
  '/display',
  '/manage',
  '/activity',
  '/jobs',
  '/docket',
  '/design',
];

// Only reads, a logs request and display settings may reach the server; anything else is answered here.
const MUTATIONS =
  /\/api\/(services\/restart|config\/deploy|storage\/|cleanup\/|secrets\/(save|create|delete|restore)|channels(\/[\w-]+\/[\w-]+)?$|companions\/[\w-]+\/(restart|remove|settings|ask|decide|undo|change|poll|pulls|review|secret|home|pause|connect|disconnect|test|whatsapp-link|whatsapp-allow|whatsapp-deny|notice|rule|rule-delete|rule-move|instructions|feature)$|inbox\/snooze|jobs\/(act|bulk|schedule)|manage\/(add|address|disks|remove|resize)|notify\/|agents\/[\w-]+\/(pair|onboarding\/finish|devices\/revoke|restart|nudges\/\w+|companions(\/[\w-]+)?)$|agents\/[\w-]+\/accounts\/(act|env\/))/;

export const shots = process.env.SHOTS;

export async function guard(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !m.text().includes('fonts.g') && errors.push(m.text()));
  // a read on the same path (GET .../instructions, GET /api/channels) goes through
  await page.route(MUTATIONS, (route) =>
    route.request().method() === 'GET' ? route.continue() : route.fulfill({ json: { ok: true, message: '(test) not sent' } }),
  );
  return errors;
}

export async function settled(page: Page) {
  // the page's loading rows (the kit's SkeletonRows), not a button busy with its own action; the gallery shows them
  if (!new URL(page.url()).pathname.endsWith('/design'))
    await expect(page.locator('[aria-busy="true"][aria-label="Loading"]:visible')).toHaveCount(0, { timeout: 20_000 });
  await expect(page.locator('main h1')).toBeVisible();
}

/** The palette, by its shortcut; the listener attaches after the shell's first render, which a loaded machine delays. */
export async function openSearch(page: Page) {
  const field = page.getByRole('combobox', { name: /Search/ });
  await expect(async () => {
    if (!(await field.isVisible()) || !(await field.evaluate((el) => el === document.activeElement)))
      await page.keyboard.press('Control+KeyK');
    await expect(field).toBeFocused({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  return field;
}

/** A list (a Group) by its header. */
export const group = (page: Page, name: string | RegExp) =>
  page.getByRole('main').getByRole('list', { name, exact: typeof name === 'string' });

/** The toast that says `text`. */
export const toast = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text });

export const shotName = (info: TestInfo, path: string) => `${shots}/${info.project.name}${path.replace(/\//g, '_') || '_'}.png`;

export const isPhone = (info: TestInfo) => info.project.name.startsWith('phone');
