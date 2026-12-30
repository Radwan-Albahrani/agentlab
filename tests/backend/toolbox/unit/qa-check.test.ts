// image/qa-check.ts (`qa-browser check <file>`): a file of checks over a stand-in for the browser.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capWaits, runChecks, shortWaits, stuckAt, type Pool } from '#image/qa-check.ts';
import { clock } from '#image/qa-clock.ts';

const dir = mkdtempSync(join(tmpdir(), 'qa-check-'));
afterAll(() => {
  Reflect.deleteProperty(globalThis, 'ran');
  rmSync(dir, { recursive: true, force: true });
});

let opened: string[] = [];
let closed = 0;
let loads = 0;
let sheets: string[] = [];
let pool: Pool = { tabs: [], open: '' };
beforeEach(() => {
  sent.length = 0;
  [opened, closed, loads, sheets, pool] = [[], 0, 0, [], { tabs: [], open: '' }];
});
const done = Promise.resolve();
const sent: number[] = [];
// a call with `ms` answers or fails after that long; 'never' stays open
class Connection {
  sendMessageToServer(
    _object: object,
    _method: string,
    params: { ms?: number | 'never'; fails?: boolean },
    options: { timeout?: number },
  ) {
    sent.push(options.timeout ?? -1);
    if (params.ms === undefined) return undefined;
    return new Promise((resolve, reject) => {
      if (params.ms === 'never') return;
      setTimeout(() => {
        if (params.fails) reject(new Error('gone'));
        else resolve(1);
      }, params.ms);
    });
  }
}
const connection = new Connection();
let limits: [string, number][] = [];
const browser = {
  _connection: connection,
  opened: (what: string) => opened.push(what),
  newContext: () => {
    const context = {
      limit: 45_000,
      setDefaultTimeout: (ms: number) => {
        context.limit = ms;
        limits.push(['element', ms]);
      },
      setDefaultNavigationTimeout: (ms: number) => limits.push(['load', ms]),
      browser: () => browser,
      newPage: () => page,
      on: () => {},
      close: () => {
        closed++;
        return done;
      },
    };
    const page = {
      context: () => context,
      on: () => {},
      url: () => 'http://app/',
      goto: () => Promise.resolve(loads++),
      evaluate: () => Promise.resolve('/list: button "Add"'),
      waitForTimeout: (ms: number) => Promise.resolve(void waits.push(ms)),
      // one call of the browser, as Playwright's client sends it
      act: (ms: number | 'never', fails = false) =>
        connection.sendMessageToServer({ _type: 'Page' }, 'act', { ms, fails }, {}),
      setContent: (html: string) => Promise.resolve(sheets.push(html)),
      screenshot: ({ path }: { path: string }) => {
        writeFileSync(path, 'jpg');
        return done;
      },
    };
    return context;
  },
};
let files = 0;
let waits: number[] = [];
async function run(checks: string, only: string[] = [], reset = '', stall?: number): Promise<string> {
  const path = join(dir, `${files++}.mjs`);
  writeFileSync(
    path,
    `export const apps = { head: 'H', base: 'B' };
    export async function open(browser, url, as) { browser.opened(url + as); return (await browser.newContext()).newPage(); }
    ${reset}
    export default (check) => { ${checks} };`,
  );
  const lines: string[] = [];
  await runChecks(browser as never, pool, {
    path,
    only,
    out: join(dir, 'shots'),
    go: () => done,
    pace: () => done,
    log: (line) => lines.push(line),
    ...(stall ? { stall } : {}),
  });
  return lines.join('\n');
}

describe('the limit of a check', () => {
  const one = (body: string) => run(`check('a', async (page) => { ${body} }, { apps: ['head'] });`, [], '', 200);

  test('counts from the last browser call that returned: many quick ones outlast it', async () => {
    expect(await one(`for (let i = 0; i < 9; i++) await page.act(40); return 'all'`)).toContain('ok     a: all\n');
  });

  test('ends a call that never answers when the limit is up', async () => {
    const from = performance.now();
    const said = await one(`await page.act(40); await page.act('never')`);
    expect(said).toContain('not done after 0.2 s without a browser call returning');
    expect(said).toContain('failed twice');
    expect(performance.now() - from).toBeLessThan(4000);
  });

  test('is not put off by calls that fail', async () => {
    const said = await one(`for (let i = 0; i < 20; i++) await page.act(40, true).catch(() => {})`);
    expect(said).toContain('not done after 0.2 s without a browser call returning');
  });

  test('has a cap, however busy the check is', async () => {
    const said = await one(`for (let i = 0; i < 40; i++) await page.act(30)`);
    expect(said).toContain('not done after 0.6 s, the most a check gets');
  });

  test('gives a page load its own time, and an element 10 s', async () => {
    limits = [];
    await run(`check('a', async () => 1, { apps: ['head'] });`);
    expect(new Set(limits.map(String))).toEqual(new Set(['element,10000', 'load,30000']));
  });

  test('a check can wait for its page to come to rest, 3 s at most', async () => {
    waits = [];
    await run(`check('a', async (page, { settle }) => settle(page), { apps: ['head'] });`);
    expect(waits).toContain(3000);
  });
});

describe('a file of checks', () => {
  test('runs on every app and prints one line where they agree, one each where they differ', async () => {
    const said = await run(`
      check('1 same', async () => 7);
      check('2 other', async (page, { app }) => app);
      check('3 quiet', async () => {}, { apps: ['head'] });`);
    expect(said).toContain('ok     1 same: 7  (head = base)\n');
    expect(said).toContain('ok     2 other  (head and base differ)\n         head: head\n         base: base\n');
    expect(said).toContain('ok     3 quiet\n');
    expect(said).toContain('5 of 5 runs ok');
    expect(sheets).toHaveLength(1);
    expect(sheets[0]).toContain('2 other · base');
    expect(existsSync(join(dir, 'shots', 'sheet_1.jpg'))).toBe(true);
  });

  test('a check has `sizes`, which pictures each size under the check', async () => {
    const said = await run(`
      check('1 sizes', async (page, { sizes }) => {
        Object.assign(page, { viewportSize: () => null, setViewportSize: async () => {} });
        const rows = await sizes(page, { widths: [320, 900], open: async () => {}, look: ({ width }) => width });
        return rows.map((r) => r.result).join();
      }, { apps: ['head'] });`);
    expect(said).toContain('ok     1 sizes: 900,320\n');
    expect(sheets[0]).toContain('1 sizes · 320x900 · head');
  });

  test('a check that fails twice is a failure, one that passes on a new page says what happened before', async () => {
    const said = await run(
      `let tries = 0;
      check('1 wrong', async (page, { same }) => same([1], [2]));
      check('2 flaky', async () => { if (!tries++) throw new Error('late'); return 'fine'; });
      check('3 after', async () => 'ran');`,
    );
    expect(said).toContain('FAILED 1 wrong: FAILED | [ 1 ], not [ 2 ] | failed twice  (head = base)');
    expect(said).toMatch(/ok {5}2 flaky .*\n(.*\n)?.*fine \| passed on a new page at the real clock; before: late/);
    expect(said).toContain('3 after: ran  (head = base)');
    expect(said).toContain('Failed: 1 wrong (head, base)');
  });

  test('a check that did not find something says once what the page had', async () => {
    const said = await run(`
      for (const n of [1, 2]) check('lost ' + n, async () => { throw new Error('Timeout. waiting for button New'); });
      check('wrong', async (page, { same }) => same(1, 2));
      for (let i = 0; i < 6; i++) check('c' + i, async () => i);`);
    expect(said.match(/the page had/g)).toHaveLength(1);
    expect(said).toContain('the page had /list: button "Add"');
  });

  test('many that fail with the same words are tried again once, for all of them', async () => {
    const same = `for (let i = 0; i < 5; i++) check('c' + i, async () => { tries++; if (tries < after) throw new Error('no menu'); }, { apps: ['head'] });
      for (let i = 0; i < 9; i++) check('fine' + i, async () => 1, { apps: ['head'] });`;
    const failed = await run(`let tries = 0; const after = 99; ${same}`);
    expect(failed.match(/failed twice$/gm)).toHaveLength(1);
    expect(failed.match(/not run again: "c0" failed twice/g)).toHaveLength(4);
    expect(failed).toContain('Failed: c0 (head); c1 (head); c2 (head); c3 (head); c4 (head)');
    const passed = await run(`let tries = 0; const after = 6; ${same}`);
    expect(passed.match(/passed on a new page/g)).toHaveLength(5); // the first one passed, so the others got their turn
  });

  test('each line comes as its check ends, before the slow ones are done', async () => {
    const said = await run(`
      check('1 slow', async () => { await new Promise((r) => setTimeout(r, 40)); }, { apps: ['head'] });
      check('2 quick', async () => 'done', { apps: ['head'] });`);
    expect(said.indexOf('2 quick')).toBeLessThan(said.indexOf('1 slow'));
  });

  test('when most checks fail they are not run again: the file is likely wrong', async () => {
    const said = await run(`
      for (let i = 0; i < 6; i++) check('c' + i, async () => { throw new Error('no button'); }, { apps: ['head'] });
      check('fine', async () => 1, { apps: ['head'] });`);
    expect(said).toContain('FAILED c5: FAILED | no button | not run again');
    expect(said).toContain('Most checks failed, which is likely a mistake in the file');
    expect(said).not.toContain('failed twice');
    expect(opened.length).toBeLessThanOrEqual(7);
  });

  test('a check that ran out of time says which line it was at, and nothing when it does not know', async () => {
    const path = join(dir, 'stuck.mjs');
    writeFileSync(path, `first;\n  await page.getByText('Save').click();\nlast;`);
    const from = (frame: string) =>
      Object.assign(new Error('closed'), { stack: `Error: closed\n    at helper (/kit/lib.mjs:9:1)\n    at ${frame}` });
    // as Node writes it, and as Bun does
    for (const frame of [`run (file://${path}?at=17:2:9)`, `run (${path}:2:9)`, `file://${path}?at=17:2:9`])
      expect(await stuckAt(Promise.reject(from(frame)), path)).toBe(
        `, at line 2: await page.getByText('Save').click();`,
      );
    expect(await stuckAt(Promise.reject(from('other (/kit/lib.mjs:3:1)')), path)).toBe('');
    expect(await stuckAt(Promise.resolve(7), path)).toBe('');
  });

  describe('checks with the same code', () => {
    const lost = `for (const w of [390, 1440]) check('menu ' + w, async (page, { app }) => { ran.push(app + w); if (!there) throw new Error('waiting for button'); return w; });`;

    test('come after the first of them, and do not run when that one finds nothing', async () => {
      const said = await run(
        `const there = false; const ran = globalThis.ran = []; ${lost} check('other', async () => 1);`,
      );
      expect(Reflect.get(globalThis, 'ran')).toEqual(['head390', 'head390']); // the second time on a new page
      expect(said).toContain('head: FAILED | waiting for button | failed twice\n         base: NOT RUN');
      expect(said).toContain('NOT RUN: 3 that do the same as "menu 390" (head)');
      expect(said).toContain('2 of 6 runs ok');
      expect(said).toContain('3 not run');
    });

    test('all run when it passes, or passes the second time', async () => {
      const said = await run(`let there = false; const ran = globalThis.ran = []; setTimeout(() => { there = true; });
        ${lost.replace("throw new Error('waiting for button')", "{ await new Promise((r) => setTimeout(r, 5)); throw new Error('waiting for button'); }")}`);
      expect(said).toContain('4 of 4 runs ok');
      expect(said).toContain('passed on a new page at the real clock; before: waiting for button');
    });

    test('all run when it failed for what it saw', async () => {
      const said = await run(
        `check('fits', async (page, { app, same }) => same(app, 'base')); for (let i = 0; i < 4; i++) check('c' + i, async () => i);`,
      );
      expect(said).toContain('head: FAILED | head, not base | failed twice\n         base: ok');
    });

    test('all run when the file is run again unchanged, by name too', async () => {
      const path = join(dir, 'again.mjs');
      writeFileSync(
        path,
        `export const apps = { head: 'H' };
        export const open = async (browser) => (await browser.newContext()).newPage();
        globalThis.ran = [];
        export default (check) => { for (const w of [1, 2, 3]) check('w' + w, async () => { globalThis.ran.push(w); throw new Error('waiting for button ' + w); }); };`,
      );
      const once = async (only: string[]) => {
        await runChecks(browser as never, pool, {
          path,
          only,
          out: join(dir, 'shots'),
          go: () => done,
          pace: () => done,
          log: () => {},
        });
        return [...new Set((Reflect.get(globalThis, 'ran') as number[]).splice(0))];
      };
      expect(await once([])).toEqual([1]);
      expect(await once(['w'])).toEqual([1, 2, 3]);
      expect(await once(['w2', 'w3'])).toEqual([2]); // that run left nothing out, so this one starts anew
    });
  });

  describe('a locator that matched nothing', () => {
    const gone = (more = '') =>
      `const gone = () => { globalThis.tries++; throw new Error(["locator.click: Timeout 10000ms exceeded.", "Call log:", "  - waiting for getByRole('button', { name: 'Save' })"${more}].join(String.fromCharCode(10))); }; globalThis.tries = 0;`;
    const tries = () => Reflect.get(globalThis, 'tries') as number;
    afterAll(() => Reflect.deleteProperty(globalThis, 'tries'));

    test('is tried once, gets its own word and what the page had, and holds back the ones behind it', async () => {
      const said = await run(`${gone()} check('save', gone); check('other', async () => 1);`);
      expect(tries()).toBe(1);
      expect(said).toContain('NO MATCH save');
      expect(said).toContain('head: NO MATCH | locator.click: Timeout 10000ms exceeded.');
      expect(said).toContain('base: NOT RUN');
      expect(said).toContain('the page had /list: button "Add"');
      expect(said).toContain('still open');
      expect(said).toContain('No match: save (head)');
      expect(said).toContain('2 of 4 runs ok in 0 s. 1 no match. 1 not run.');
      expect(said).not.toContain('FAILED save');
      expect(said).not.toContain('Failed:');
    });

    test('is a failure of the other app when the first one has the element', async () => {
      const said = await run(`${gone()} check('save', async (page, { app }) => app === 'base' && gone());`);
      expect(tries()).toBe(2);
      expect(said).toContain('base: FAILED | locator.click: Timeout 10000ms exceeded.');
      expect(said).not.toContain('NO MATCH');
    });

    test('is tried twice and FAILED when the same file is run again', async () => {
      const checks = `${gone()} for (let i = 0; i < 5; i++) check('c' + i, gone, { apps: ['head'] });`;
      expect(await run(checks)).not.toContain('failed twice');
      const again = await run(checks);
      expect(tries()).toBeGreaterThan(5);
      expect(again).toContain('failed twice');
      expect(again).not.toContain('NO MATCH');
      expect(again).toContain('Failed: c0 (head); c1 (head)');
    });

    test('keeps its second try when something matched, or the wait was shorter than the whole', async () => {
      for (const more of [`, "  - locator resolved to <button hidden>"`, '']) {
        const said = await run(
          `${more ? gone(more) : gone().replace('10000ms', '500ms')} check('save', gone, { apps: ['head'] });`,
        );
        expect(tries()).toBe(2);
        expect(said).toContain('FAILED save: FAILED');
      }
    });

    test('passes on its first try when the element is only late', async () => {
      // the element is there after 7 s: a wait that allows less than that finds nothing
      const said = await run(
        `check('late', async (page) => { if (page.context().limit < 7000) throw new Error('not yet'); return 'there'; }, { apps: ['head'] });`,
      );
      expect(said).toContain('ok     late: there\n');
      expect(said).not.toContain('passed on a new page');
    });
  });

  test('a wait for an element is cut to 10 s in a check, a load, waitForFunction and `open` are not', async () => {
    const calls = [
      ['Frame', 'click', 45_000],
      ['Frame', 'waitForSelector', 0],
      ['ElementHandle', 'fill', 2000],
      ['Frame', 'goto', 45_000],
      ['Frame', 'waitForFunction', 45_000],
      ['Page', 'screenshot', 45_000],
    ];
    await run(
      `check('calls', async (page) => { for (const [_type, method, timeout] of ${JSON.stringify(calls)}) page.context().browser()._connection.sendMessageToServer({ _type }, method, {}, { timeout }); }, { apps: ['head'] });`,
    );
    expect(sent.splice(0)).toEqual([10_000, 10_000, 2000, 45_000, 45_000, 45_000]);
    void browser._connection.sendMessageToServer({ _type: 'Frame' }, 'click', {}, { timeout: 45_000 });
    expect(sent.splice(0)).toEqual([45_000]); // outside a check, as `open` is
  });

  describe('after five failures in a row', () => {
    const broken = `for (let i = 0; i < 20; i++) check('c' + i, async () => { throw new Error('no button'); }, { apps: ['head'] });`;

    test('stops, and names what did not run as not run', async () => {
      const said = await run(broken);
      const ran = said.match(/failed once/g)?.length ?? 0;
      expect(ran).toBeGreaterThanOrEqual(5);
      expect(ran).toBeLessThanOrEqual(7); // the ones that were on their way
      expect(said).toContain(`${20 - ran} did not run and their claims are still open`);
      expect(said).toContain(`0 of 20 runs ok in 0 s. ${20 - ran} not run. Failed: c0 (head)`);
      expect(said).toMatch(/Not run: .*c19 \(head\)/);
      expect(said.split('Failed:')[1]).not.toContain('c19');
      expect(said).not.toContain('failed twice');
    });

    test('goes through all of them when the same file is run again, and stops anew once it changed', async () => {
      const first = await run(broken);
      expect(first).toContain('STOPPED');
      const again = await run(broken);
      expect(again).not.toContain('STOPPED');
      expect(again.match(/failed once/g)).toHaveLength(20);
      expect(await run(broken)).toContain('STOPPED');
      expect(await run(`${broken} /* another */`)).toContain('STOPPED');
    });

    test('goes on when one passes between them', async () => {
      const said = await run(
        `for (let i = 0; i < 20; i++) check('c' + i, async () => { if (i % 4) throw new Error('no button'); }, { apps: ['head'] });`,
      );
      expect(said).not.toContain('STOPPED');
      expect(said).toContain('5 of 20 runs ok');
    });

    test('a check that ran on one app only is not called ok', async () => {
      const said = await run(
        `check('half', async () => { await new Promise((r) => setTimeout(r, 50)); return 1; });
        for (let i = 0; i < 20; i++) check('c' + i, async () => { throw new Error('no button'); }, { apps: ['head'] });`,
      );
      expect(said).toContain('STOPPED');
      expect(said).toContain('PARTLY half  (head and base differ)\n         head: 1\n         base: NOT RUN');
    });
  });
});

describe('its pages', () => {
  test('that a check opened itself are closed when it fails or runs late, and left to it when it passes', async () => {
    const own = (name: string, then: string) =>
      `check('${name}', async (page) => { await page.context().browser().newContext(); ${then} }, { apps: ['head'] });`;
    await run(`${own('fine', '')} check('b', () => 1, { apps: ['head'] });`);
    expect(closed).toBe(1); // the picture sheet's
    closed = 0;
    await run(
      `${own('wrong', "throw new Error('no');")} ${Array.from({ length: 4 }, (_, i) => `check('c${i}', () => 1, { apps: ['head'] });`).join('')}`,
    );
    expect(closed).toBe(5); // the sheet's, the failed check's two pages, and those of its second try
  });

  test('are shared by checks of the same kind, loaded again between them, and kept for the next run', async () => {
    const checks = `for (let i = 0; i < 9; i++) check('c' + i, async () => i, { apps: ['head'] }); check('ar', async () => 1, { apps: ['head'], as: 'ar' });`;
    await run(checks);
    expect(opened.filter((o) => o === 'H').length).toBeLessThanOrEqual(3);
    expect(opened.filter((o) => o === 'Har')).toHaveLength(1);
    expect(loads).toBe(10 - opened.length);
    const before = opened.length;
    await run(checks, ['c1']);
    expect(opened).toHaveLength(before);
  });

  test('that no check waits for any more make room for other kinds', async () => {
    await run(`for (let i = 0; i < 20; i++) check('c' + i, async () => i, { apps: ['head'], as: 'user' + i });`);
    expect(opened).toHaveLength(20);
    expect(pool.tabs.length).toBeLessThanOrEqual(6);
    expect(closed).toBe(20 - pool.tabs.length + 1); // and the one the sheets are drawn on
  });

  test('come back with reset instead of a load, and are opened again when it fails or a check asks for it', async () => {
    const reset = (body: string) => `export const reset = async () => { ${body} };`;
    const checks = `for (let i = 0; i < 6; i++) check('c' + i, async () => i, { apps: ['head'] });`;
    await run(checks, [], reset(''));
    expect([loads, opened.length]).toEqual([0, 3]);
    await run(checks, [], reset(`throw new Error('stuck')`));
    expect(opened).toHaveLength(9);
    await run(`check('new', async () => 1, { apps: ['head'], fresh: true });`);
    expect(opened).toHaveLength(10);
  });

  test('are opened again when the file opens them another way', async () => {
    await run(`check('a', async () => 1, { apps: ['head'] });`);
    pool.open = 'another';
    const was = closed;
    await run(`check('a', async () => 1, { apps: ['head'] });`);
    expect(closed).toBe(was + 2); // the page and the one the sheets are drawn on
    expect(opened).toHaveLength(2);
  });
});

describe('a wait for an element that is not there', () => {
  // a call that stays pending until it is cancelled, as Playwright's does, or answers on its own after a while
  class Pending {
    sendMessageToServer(_object: object, _method: string, _params: object, options: { signal?: AbortSignal }) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 700, 'as long as it would');
        options.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(
            new Error(
              "locator.click: aborted\nCall log:\n  - waiting for getByRole('button')\n  - operation was aborted: x\n",
            ),
          );
        });
      });
    }
  }
  const connection = new Pending();

  // a main frame of a page with the fast clock, at rest or not, on which the locator matches `count` elements
  async function frame(rest: boolean, count: number) {
    const asked: string[] = [];
    const raw = {
      on: () => {},
      mouse: { down: () => done, up: () => done },
      context: () => ({ newCDPSession: () => Promise.resolve({ on: () => {}, send: () => done }) }),
      addInitScript: () => done,
      evaluate: (_fn: unknown, args: unknown) => Promise.resolve(Array.isArray(args) ? rest : undefined),
      waitForTimeout: () => done,
      waitForFunction: () => done,
      goto: () => Promise.resolve(null),
      mainFrame: () => main,
    };
    const main = {
      page: () => page,
      locator: (selector: string) => ({
        count: () => {
          asked.push(selector);
          return Promise.resolve(count);
        },
      }),
    };
    const page = await clock({ newPage: () => Promise.resolve(raw) } as never).newPage();
    return { main: Object.assign(main, { _type: 'Frame' }), asked };
  }
  const button = { selector: 'internal:role=button[name="New"i]' };
  const click = (object: object, params: object = button) =>
    shortWaits.run<Promise<unknown>>(true, () => connection.sendMessageToServer(object, 'click', params, {}));
  beforeAll(() => {
    capWaits({ _connection: connection } as never);
  });

  test('ends early on a page at rest, as a time limit, with the call log', async () => {
    const { main, asked } = await frame(true, 0);
    const failed = await click(main).catch((e: unknown) => e as Error);
    expect(failed).toMatchObject({ name: 'TimeoutError' });
    expect((failed as Error).message).toStartWith('Timeout cut short: nothing matches');
    expect((failed as Error).message).toContain("waiting for getByRole('button')");
    expect((failed as Error).message).not.toContain('operation was aborted');
    expect(asked[0]).toBe('internal:role=button[include-hidden=true][name="New"i]'); // a hidden one counts
  });

  test('goes on while something matches, the page is busy, or it waits for something to go', async () => {
    const here = await frame(true, 1);
    const busy = await frame(false, 0);
    const gone = await frame(true, 0);
    const answers: unknown[] = await Promise.all([
      click(here.main),
      click(busy.main),
      click(gone.main, { selector: 'text=Old', state: 'hidden' }),
      click(gone.main, { selector: 'iframe >> internal:control=enter-frame >> text=Old' }),
    ]);
    expect(answers).toEqual(Array.from({ length: 4 }, () => 'as long as it would'));
  });
});

test('a file without checks, or a name none has, says so', async () => {
  const why = (ran: Promise<string>) => ran.catch(String);
  expect(await why(run(''))).toContain('the file has no checks');
  expect(await why(run(`check('a', async () => 1)`, ['b']))).toContain('no check has b in its name');
});
