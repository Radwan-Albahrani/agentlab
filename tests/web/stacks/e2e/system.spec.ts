import { expect, test, type Page } from '@playwright/test';
import {
  asksAll,
  atRest,
  fakeKeyboard,
  group,
  guard,
  isPhone,
  keyboard,
  menuItem,
  opened,
  settled,
  sheetsSettled,
  shotName,
  shots,
  withHostAgent,
} from '#tests/web/support/e2e.ts';

// System: the machine's pages (services, secrets, storage, notifications) and what shows while presenting.

// a handler passing a request through to the hub may still run as the test ends: let it finish before the page goes
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));

test('system: how the machine is doing, and its pages a row each @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/system');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByRole('link', { name: /^Agents online 3 of 3/ })).toHaveAttribute('href', '/agents');
  await main.getByRole('link', { name: /^Services/ }).click();
  await expect(page).toHaveURL(/\/services$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Services');
});

test('system: the host agent on top, up or down, and outside the agents’ count (intercepted) @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  await withHostAgent(page, 'offline');
  await page.goto('/system');
  await settled(page);
  const main = page.getByRole('main');
  const host = main.getByRole('region', { name: 'Host agent' });
  await expect(host).toContainText('Offline');
  await expect(host.getByRole('button', { name: 'Chat' })).toHaveCount(0); // nothing to chat with while it's down
  await expect(main.getByText('Host agent offline')).toBeVisible();
  await expect(main.getByRole('link', { name: /^Agents online 3 of 3/ })).toBeVisible();
  if (shots) await page.screenshot({ path: shotName(info, '/system_host'), fullPage: true });
});

test('services: logs open with text, and a restart asks first (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const restarted: unknown[] = [];
  await page.route(/\/api\/services\/restart$/, (route) => {
    restarted.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: '(test) restarting' } });
  });
  await page.goto('/services');
  await settled(page);
  const row = group(page, 'admin').getByRole('listitem').filter({ hasText: 'Scout' });
  await row.getByRole('button', { name: 'Scout: actions' }).click();
  await menuItem(page, 'Logs').click();
  const logs = page.getByRole('dialog').locator('pre[data-logs]');
  await expect(logs).toBeVisible();
  await expect(logs).not.toHaveText(/Fetching the last/, { timeout: 30_000 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await row.getByRole('button', { name: 'Scout: actions' }).click();
  await menuItem(page, 'Restart…').click();
  const confirm = page.getByRole('alertdialog', { name: /^Restart .+\?$/ });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  expect(restarted).toEqual([]);
  await row.getByRole('button', { name: 'Scout: actions' }).click();
  await menuItem(page, 'Restart…').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Restart' }).click();
  await expect.poll(() => restarted.length).toBe(1);
  await expect(row).toContainText('Restarting…');
});

test('secrets: search and filters narrow the list and live in the URL @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/secrets');
  await settled(page);
  const main = page.getByRole('main');
  const rows = group(page, 'Cluster secrets').getByRole('listitem');
  await expect(rows.nth(2)).toBeVisible(); // the list is drawn once the secrets are read
  const total = await rows.count();
  await main.getByRole('searchbox', { name: 'Search secrets' }).fill('scout');
  await expect(rows).not.toHaveCount(total);
  expect(await rows.count()).toBeGreaterThan(0);
  for (const text of await rows.allInnerTexts()) expect(text.toLowerCase()).toContain('scout');
  await expect(page).toHaveURL(/[?&]q=scout/);
  await main.getByRole('searchbox', { name: 'Search secrets' }).fill('');
  await expect(rows).toHaveCount(total);
  await expect(page).not.toHaveURL(/[?&]q=/);
  await main.getByRole('button', { name: /^On change:/ }).click();
  await menuItem(page, /^Read when used/, { role: 'menuitemradio' }).click();
  await expect(page).toHaveURL(/effect=read/);
  await expect(rows).not.toHaveCount(total);
  const reads = await rows.count();
  expect(reads).toBeGreaterThan(0);
  await page.reload();
  await settled(page);
  await expect(rows).toHaveCount(reads);
  await main.getByRole('searchbox', { name: 'Search secrets' }).fill('no-such-secret-anywhere');
  await expect(main.getByText('No secrets match')).toBeVisible();
});

test('secrets: a secret opens read-only and explains itself; its ••• has the rest @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/secrets');
  await settled(page);
  const rows = group(page, 'Cluster secrets');
  await rows.getByRole('button', { name: /^Cloudflare API token Read when used/ }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByLabel('Value')).toBeVisible();
  await expect(sheet.getByRole('textbox')).toHaveCount(0); // read, not edited
  await expect(sheet).toContainText('How to get or replace it');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await rows.getByRole('button', { name: 'Cloudflare API token: actions' }).click();
  for (const item of ['View', 'Edit', /^(History|No earlier versions)/, 'Delete…'])
    await expect(page.getByRole('menuitem', { name: item })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('secrets: a delete asks first (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const deleted: unknown[] = [];
  await page.route(/\/api\/secrets\/delete$/, (route) => {
    deleted.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: '(test) not deleted' } });
  });
  await page.goto('/secrets');
  await settled(page);
  await group(page, 'Cluster secrets').getByRole('button', { name: 'unmapped-note.txt: actions' }).click();
  await menuItem(page, 'Delete…').click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('unmapped-note.txt');
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect.poll(() => deleted).toEqual([expect.objectContaining({ name: 'unmapped-note.txt' })]);
});

test('storage: what is used, per disk and folder, and a cleanup on demand (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/storage');
  await settled(page);
  // the budget is the one number; the disks below are its detail
  await expect(page.getByRole('main').getByText('83 GB of 100 GB used · 83%')).toBeVisible();
  await expect(page.getByRole('main').getByText(/disks together/)).toHaveCount(0);
  await expect(group(page, 'Disks')).toContainText('admin@example.com');
  await expect(group(page, 'Disks')).toContainText('sara@example.com');
  await expect(group(page, /^admin · /)).toContainText('workspace/app');
  await group(page, 'Reclaim space').getByRole('button', { name: 'Clean up now' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Clean up every agent now?' });
  await confirm.getByRole('button', { name: 'Clean up' }).click();
  await expect(page.locator('[data-slot="toast"]').filter({ hasText: '(test) not sent' })).toBeVisible();
});

test('notifications: this device, linking an iPhone, and the homelab alerts @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/notifications');
  await settled(page);
  await expect(group(page, 'On this device').getByRole('switch', { name: 'Notify me here' })).toBeVisible();
  await expect(group(page, 'Link your iPhone')).toContainText('Install Bark');
  await expect(group(page, 'Finished chats').getByRole('radio', { name: 'Every chat' })).toBeChecked();
  await expect(group(page, 'Homelab alerts').getByRole('switch', { name: 'Memory pressure' })).toBeChecked();
});

// Manage agents as a tailnet with published ports answers it: sara is https only, lab can't be switched off yet.
async function plainHttp(page: Page, https = true) {
  await asksAll(page);
  const agent = (id: string, more: object = {}) => ({
    id,
    value: 'default',
    fixed: false,
    host: false,
    blocked: '',
    held: false,
    ...more,
  });
  const lab = 'HTTPS isn’t serving lab’s t3 yet, so turning plain http off would lock you out.';
  await page.route(/\/api\/manage$/, async (route) => {
    const answer = await route.fetch();
    const json = (await answer.json()) as object;
    const http = {
      https,
      url: https ? 'https://box.tail1234.ts.net:8443' : '',
      everyone: true,
      blocked: https ? lab : '',
      held: false,
      agents: https
        ? [agent('sara', { value: 'off' }), agent('lab', { blocked: lab }), agent('host', { host: true })]
        : [],
    };
    await route.fulfill({ response: answer, json: { ...json, http } });
  });
}

// on desktops, and again on a phone
for (const on of ['', ' @phone']) {
  test(`manage: plain http for everyone, an agent and the host agent, refused while HTTPS lacks a port (intercepted)${on}`, async ({
    page,
  }, info) => {
    await guard(page);
    await plainHttp(page);
    const asked: unknown[] = [];
    await page.route(/\/api\/manage\/http$/, (route) => {
      asked.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, message: '(test) changing' } });
    });
    for (const width of isPhone(info) ? [390, 320] : [1440]) {
      await page.setViewportSize({ width, height: isPhone(info) ? 844 : 1000 });
      await page.goto('/manage');
      await settled(page);
      const rows = group(page, 'Plain HTTP');
      await expect(rows).toContainText('HTTPS only');
      const shot = async (name: string) => {
        if (!shots) return;
        await page.waitForTimeout(700); // the sheet has finished opening
        await page.screenshot({ path: shotName(info, `/${name}-${width}`) });
      };
      // the whole group in view, clear of the tab bar
      await rows.evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
      });
      await shot('rows');
      const sheet = page.getByRole('dialog');
      const off = sheet.getByRole('radio', { name: 'HTTPS only', exact: true });
      for (const [row, name] of [
        [/^Everyone/, 'everyone'],
        [/^lab/, 'refused'],
        [/^host/, 'host'],
      ] as const) {
        await rows.getByRole('button', { name: row }).click();
        await expect(sheet).toBeVisible();
        if (name !== 'host') {
          await expect(sheet).toContainText('would lock you out');
          await expect(off).toHaveCount(0);
        }
        await shot(name);
        await page.keyboard.press('Escape');
        await sheetsSettled(page);
      }
      await rows.getByRole('button', { name: /^host/ }).click();
      await opened(sheet); // a click on the radio while the sheet still slides lands beside it
      await off.click();
      const confirm = page.getByRole('alertdialog', { name: 'Plain HTTP for host?' });
      await expect(confirm).toContainText('paired again on the https one');
      await shot('confirm');
      await confirm.getByRole('button', { name: 'Change' }).click();
      await expect.poll(() => asked.at(-1)).toEqual({ id: 'host', http: 'off' });
      await sheetsSettled(page);
    }
  });

  test(`manage: without tailnet HTTPS, plain http says why there is nothing to choose (intercepted)${on}`, async ({
    page,
  }, info) => {
    await guard(page);
    await plainHttp(page, false);
    for (const width of isPhone(info) ? [390, 320] : [1440]) {
      await page.setViewportSize({ width, height: isPhone(info) ? 844 : 1000 });
      await page.goto('/manage');
      await settled(page);
      const rows = group(page, 'Plain HTTP');
      await expect(page.getByRole('main')).toContainText('Turn on [auth.tailscale] https in cluster.toml to choose.');
      await expect(rows.getByRole('button')).toHaveCount(0);
      await rows.evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
      });
      if (shots) await page.screenshot({ path: shotName(info, `/nohttps-${width}`) });
    }
  });
}

for (const on of ['', ' @phone']) {
  test(`shared builds: who shares is one row on Manage agents, and Storage counts what is held (intercepted)${on}`, async ({
    page,
  }, info) => {
    await guard(page);
    await asksAll(page);
    const asked: unknown[] = [];
    await page.route(/\/api\/manage\/builds$/, (route) => {
      asked.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, message: '(test) changing' } });
    });
    for (const width of isPhone(info) ? [390, 320] : [1440]) {
      await page.setViewportSize({ width, height: isPhone(info) ? 844 : 1000 });
      const shot = async (name: string) => {
        if (!shots) return;
        await page.waitForTimeout(700); // the sheet has finished opening
        await page.screenshot({ path: shotName(info, `/${name}-${width}`) });
      };
      await page.goto('/manage');
      await settled(page);
      const rows = group(page, 'Shared builds');
      await expect(rows).toContainText('Each person’s own agents');
      await rows.evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
      });
      await shot('row');
      await rows.getByRole('button', { name: /^Who shares/ }).click();
      const sheet = await opened(page.getByRole('dialog', { name: 'Shared builds' }));
      await expect(sheet.getByRole('radio')).toHaveCount(3);
      await shot('choices');
      await sheet.getByRole('radio', { name: /^Everyone who has the same code/ }).click();
      await expect.poll(() => asked.at(-1)).toEqual({ share: 'everyone' });
      await sheetsSettled(page);
      await page.goto('/storage');
      await settled(page);
      const part = page.getByRole('main').getByText('Shared builds');
      await expect(part.first()).toBeVisible();
      await part.first().evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
      });
      await shot('storage');
    }
  });
}

for (const on of ['', ' @phone']) {
  test(`cpus: everyone can share the machine, set on Manage agents (intercepted)${on}`, async ({ page }, info) => {
    await guard(page);
    await asksAll(page);
    const asked: unknown[] = [];
    await page.route(/\/api\/manage\/cpus$/, (route) => {
      asked.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, message: '(test) changing' } });
    });
    for (const width of isPhone(info) ? [390, 320] : [1440]) {
      await page.setViewportSize({ width, height: isPhone(info) ? 844 : 1000 });
      const shot = async (name: string) => {
        if (shots) await page.screenshot({ path: shotName(info, `/cpus-${name}-${width}`) });
      };
      await page.goto('/manage');
      await settled(page);
      const row = page.getByRole('main').getByRole('button', { name: /^CPUs for everyone/ });
      await row.evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
      });
      await shot('row');
      await row.click();
      const sheet = await opened(page.getByRole('dialog', { name: 'CPUs' }));
      await expect(sheet.getByRole('button', { name: 'Change' })).toBeDisabled();
      await shot('number');
      await sheet.getByRole('switch', { name: 'Share the machine' }).click();
      await expect(sheet.getByRole('textbox', { name: 'CPUs' })).toHaveCount(0);
      await shot('shared');
      await sheet.getByRole('button', { name: 'Change' }).click();
      await expect.poll(() => asked.at(-1)).toEqual({ cpus: 'auto' });
      await sheetsSettled(page);
    }
  });
}

const LONG = [
  '# How we work',
  '',
  '- Write commit messages in English, in the imperative.',
  '- Ask before installing anything system-wide.',
  '- Never push to `main`: open a pull request.',
  '',
  '## Deploys',
  '',
  'Deploys happen on weekdays. Check the status page at https://status.example.com/very/long/path/without-any-break first.',
  '',
  '```sh',
  'make check && make test',
  '```',
  '',
  'اكتب بالعربية عندما يكتب لك شخص بالعربية.',
  ...Array.from({ length: 14 }, (_, i) => `- Rule ${i + 1}: keep changes small and say what you checked.`),
].join('\n');

/** The hub's answers about "Instructions for everyone", kept by the page's test. */
async function instructions(page: Page, start = '') {
  const kept = { text: start, revision: 'r0' };
  const asked: { text: string; revision: string }[] = [];
  await page.route(/\/api\/instructions$/, (route) => route.fulfill({ json: kept }));
  await page.route(/\/api\/manage\/instructions$/, (route) => {
    const body = route.request().postDataJSON() as { text: string; revision: string };
    asked.push(body);
    const saved = body.revision === kept.revision;
    if (saved) Object.assign(kept, { text: body.text, revision: `r${asked.length}` });
    return route.fulfill({ json: { ok: true, message: { ...kept, saved } } });
  });
  return { kept, asked };
}

for (const on of ['', ' @phone']) {
  test(`instructions: one text for every agent, set on Manage agents, read on an agent (intercepted)${on}`, async ({
    page,
  }, info) => {
    await guard(page);
    await asksAll(page);
    if (isPhone(info)) await fakeKeyboard(page);
    const { kept, asked } = await instructions(page);
    for (const width of isPhone(info) ? [390, 320] : [1440]) {
      await page.setViewportSize({ width, height: isPhone(info) ? 844 : 1000 });
      const shot = async (name: string) => {
        if (shots) await page.screenshot({ path: shotName(info, `/instructions-${name}-${width}`) });
      };
      Object.assign(kept, { text: '', revision: 'r0' });
      await page.goto('/manage');
      await settled(page);
      const row = page.getByRole('main').getByRole('button', { name: /^Instructions for everyone/ });
      await expect(row).toContainText('Not set');
      await row.evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
      });
      await shot('row-empty');
      await row.click();
      const sheet = await opened(page.getByRole('dialog', { name: 'Everyone' }));
      const save = sheet.getByRole('button', { name: 'Save' });
      // the whole header fits a narrow phone
      await expect(save).toBeInViewport({ ratio: 1 });
      await expect(save).toBeDisabled();
      await shot('sheet-empty');
      const box = sheet.getByRole('textbox', { name: 'Instructions for everyone' });
      await box.fill('x'.repeat(8001));
      await expect(save).toBeDisabled();
      await box.fill(LONG);
      await shot('sheet-long');
      if (isPhone(info)) {
        await box.focus();
        await keyboard(page, 336);
        await atRest(sheet);
        await shot('sheet-keyboard');
        await keyboard(page, 0);
        await atRest(sheet);
      }
      await save.click();
      await expect.poll(() => asked.at(-1)).toEqual({ text: LONG, revision: 'r0' });
      await sheetsSettled(page);
      await expect(row).toContainText('Set');
      await shot('row-set');

      // someone else saves while this sheet is open: nothing is overwritten unseen
      await page.goto('/manage'); // the first save's toast would cover the sheet's header
      await settled(page);
      await row.click();
      await opened(sheet);
      await shot('sheet-filled');
      await box.fill('Mine.');
      Object.assign(kept, { text: 'Theirs: write tests first.', revision: 'other' });
      await save.click();
      await expect(sheet.getByText('Someone else saved this')).toBeVisible();
      await sheet.getByText('Someone else saved this').scrollIntoViewIfNeeded();
      await shot('sheet-conflict');
      expect(kept.text).toBe('Theirs: write tests first.');
      await sheet.getByRole('button', { name: 'Use their text' }).click();
      await expect(box).toHaveValue('Theirs: write tests first.');
      await sheet.getByRole('button', { name: 'Remove for everyone…' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
      await expect.poll(() => asked.at(-1)).toEqual({ text: '', revision: 'other' });
      await sheetsSettled(page);

      Object.assign(kept, { text: LONG, revision: 'long' });
      await page.goto('/agents/admin');
      await settled(page);
      const read = page.getByRole('main').getByRole('button', { name: /^Instructions for everyone/ });
      await read.evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
      });
      await shot('agent-row');
      await read.click();
      const reading = await opened(page.getByRole('dialog', { name: 'Instructions for everyone' }));
      await expect(reading).toContainText('How we work');
      await expect(reading.getByRole('textbox')).toHaveCount(0);
      await shot('agent-sheet');
    }
  });
}

test('presenting: three states per item, and a hidden one is gone from its page @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/display');
  await settled(page);
  const pick = async (item: string, mode: string) => {
    await group(page, 'Overview')
      .getByRole('button', { name: new RegExp(`^${item}:`) })
      .click();
    await menuItem(page, mode, { role: 'menuitemradio', exact: true }).click();
    await expect(group(page, 'Overview').getByRole('button', { name: `${item}: ${mode}` })).toBeVisible();
  };
  try {
    await pick('Needs you', 'Always hide');
    await page.goto('/');
    await settled(page);
    await expect(page.getByRole('main').getByRole('group', { name: 'Decisions' })).toHaveCount(0);
  } finally {
    await page.goto('/display');
    await settled(page);
    await pick('Needs you', 'Show');
  }
});

test('presenting by shortcut hides infrastructure and leaves no trace @one-theme', async ({ page, request }) => {
  await guard(page);
  await page.goto('/services');
  await settled(page);
  await page.keyboard.press('Alt+Shift+KeyP');
  try {
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByText(/presenting/i)).toHaveCount(0);
    await expect.poll(async () => (await request.get('/api/services')).status()).toBe(404);
    expect((await request.get('/api/secrets/value?name=companions/scout/owner.txt')).status()).toBe(404);
  } finally {
    await page.keyboard.press('Alt+Shift+KeyP');
    await expect.poll(async () => (await request.get('/api/services')).status()).toBe(200);
  }
});
