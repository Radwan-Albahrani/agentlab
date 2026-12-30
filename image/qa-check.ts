// `qa-browser check <file>`: runs all the checks of a file at once and prints a line for each, then picture sheets. Trying claims
// one step at a time spends its minutes between the steps; here the browser goes through dozens of them in one go.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import type { Browser, BrowserContext, Frame, Locator, Page } from 'playwright';
import { entering, QUIET, rests, type pace as setPace } from './qa-clock.ts';
import { grids, SHEET_WIDTH, type Picture } from './qa-plan.ts';
import { sizes, type loadTracker, type Looked, type SizesOptions } from './qa-sizes.ts';

const MOST_AT = 3; // checks at once: more pages than that in one Chrome only wait for each other
const AT = Math.min(MOST_AT, availableParallelism()); // fewer on a container capped below that
const KEPT = 6; // open pages, the ones kept for the next run included
const LIMIT_MS = 30_000; // the longest a check goes without one of its browser calls returning
const CAP = 3; // times that limit is the most a check gets, however busy
const WAIT_MS = 10_000; // the most a script waits for something on its page
const QUIET_MS = LIMIT_MS * CAP; // a page a check opened itself that went nowhere for this long is left over: no check takes longer
const FEW = 3; // failures that are always run again: more than that and than half of all is a mistake in the file
const ROW = MOST_AT * 2 - 1; // failures in a row, none passing between them, that stop a run: the rest would only sit out its limits
const STUCK_MS = 1000; // for a check whose pages were closed to fail
const REST_MS = 3000; // the longest wait for a page to come to rest
const OFFERS = 700; // characters of what a page has to click, beside a check that did not find its own
const LOOK_MS = 200; // how often a wait is looked at for being hopeless
const GAVE_UP = `Timeout cut short: nothing matches, and the page came to rest before the ${WAIT_MS / 1000} s were over`;

export const CHECK_HELP = `usage: qa-browser check <file.mjs> [part of a name ...]    (a part: only the checks whose name has it)
The file has every check of your claims; they run ${AT} at a time, a line for each and a picture at its end:
  export const apps = { head: 'http://localhost:5173', base: 'http://localhost:5273' };      // base only when compared
  export async function open(browser, url, as) {                     // a page signed in and ready, for the checks to share
    const page = await (await browser.newContext({ locale: as === 'arabic' ? 'ar' : 'en' })).newPage();
    await page.goto(url); await page.getByText('Trees').waitFor(); return page;
  }
  export const reset = async (page, { go }) => { ... };              // optional: back to the start without a load
  export default (check) => {
    check('1 a tap opens the sheet', async (page, { same }) => {
      await page.getByText('Tree 7').click();
      same(await page.getByRole('dialog').count(), 1);               // or return a value: it is in the table
    });
    for (const width of [390, 1440]) check('2 fits at ' + width, async (page) => { ... }, { apps: ['head'], as: 'arabic' });
  };
A check starts on the page as \`open\` left it, stands alone, and fails when it throws. In a check, a wait for something on
the page is ${WAIT_MS / 1000} s at most, whatever \`timeout\` it passes; page loads, waitForFunction and \`open\` keep theirs.
A check ends when no browser call of it has returned for ${LIMIT_MS / 1000} s, and at ${(LIMIT_MS * CAP) / 1000} s in any case.
Its second argument has: app, url, as,
go(page, address, locator), shot(label) for a picture on the way, same(actual, wanted), assert, pace(page, 1),
settle(page): waits, ${REST_MS / 1000} s at most, until the page is at rest. Use it, never a count of frames or a timer inside the page.
One page at several sizes, light and dark is one check, not one per size (a load takes many times a resize):
  const rows = await sizes(page, { widths: [320, 390, [800, 1280]], schemes: ['light', 'dark'],
    open: async () => { await page.goto(url + '/list'); await page.getByText('Trees').waitFor(); },
    look: ({ width }) => page.getByRole('row').count() });       // one row per width and scheme: { width, scheme, result }
It loads at the widest, then resizes to the narrowest and loads there too: where the two differ (a page that reads its
size at load) every size is loaded anew, else the others are resized. Loop over languages outside it.
Options: { apps: [...], as: 'anything open() knows', fresh: true (a newly opened page), slow: true (the real clock, for
what measures time or drags) }. Each line comes as its check ends, so put no \`timeout\` around it: that is refused. A check that did
not find something prints what the page had instead: take the names from there, for all of them at once. NO MATCH: a locator
found nothing in ${WAIT_MS / 1000} s, or sooner on a page where nothing is left to happen. That says nothing about the claim yet and it is not
run again: fix the locator and run it by name. When it is the app that lacks the element, run the same file again unchanged:
then every wait is a full one, and it is tried twice and FAILED. Anything else that
fails is run again, on a new page at the real clock, and only then called FAILED; when most fail, the file is wrong: fix it
and run them again by name.
Checks with the same code (a loop over widths, languages, cases) and the other apps wait for the first of them: when that one does not find
what it looks for, they are NOT RUN. So write a loop, not copies, and put the case that surely works first.
After ${ROW} failures in a row the run stops and names the checks it did not run: those say nothing about their claims yet. Fix the
file and run it again. When the app is what is broken, run the same file again unchanged: then it goes through all of them.`;

interface Tools {
  app: string;
  url: string;
  as: string;
  go: Go;
  pace: typeof setPace;
  assert: typeof assert;
  same: (actual: unknown, wanted: unknown) => void;
  shot: (label: string) => Promise<void>;
  settle: (page: Page) => Promise<void>;
  sizes: <R>(page: Page, options: SizesOptions<R>) => Promise<Looked<R>[]>;
}
type Go = (page: Page, to: string, seen: Locator) => Promise<unknown>;
type Run = (page: Page, tools: Tools) => unknown;
interface Options {
  apps?: string[];
  as?: string;
  fresh?: boolean;
  slow?: boolean;
}
interface CheckFile {
  apps: Record<string, string>;
  open: (browser: Browser, url: string, as: string) => Promise<Page | { page: Page }>; // a kit's helper gives the second
  reset?: (page: Page, tools: Tools) => Promise<unknown>;
  default: (check: (name: string, run: Run, options?: Options) => void) => unknown;
}
interface Case extends Options {
  n: number;
  name: string;
  run: Run;
  app: string;
  key: string; // cases with the same one can share a page
  after?: Case; // the one that goes ahead: what it doesn't find, this one wouldn't either
}
// Where the time of a run went, in ms over all workers.
interface Spent {
  opening: number;
  back: number;
  passed: number;
  failed: number;
  pictures: number;
}
interface Tab {
  page: Page;
  key: string;
  home: string;
  used: boolean;
  problems: string[];
}
interface Outcome {
  ok: boolean;
  said: string;
  ms: number;
  problems: string[];
  pictures: Picture[];
  offers?: string;
  late?: Promise<unknown>; // the check itself, when it ran out of time
  lost?: boolean; // it waited for something that did not come
  unfound?: boolean; // its locator matched nothing at all
}
/** The pages a session keeps between runs, and the text of the `open` that made them. */
export interface Pool {
  tabs: Tab[];
  open: string;
  stopped?: string; // the file of a run that left checks out: the same again runs all it is asked for
}

/** Set while a script's own steps run: their waits for an element are cut to WAIT_MS. */
export const shortWaits = new AsyncLocalStorage<boolean>();

// The calls of Playwright's frames and elements that wait for an element; loads and waitForFunction are not among them.
const ELEMENT_CALLS = new Set(
  `ariaSnapshot blur boundingBox check click dblclick dispatchEvent dragAndDrop drop fill focus getAttribute hover
  innerHTML innerText inputValue isChecked isDisabled isEditable isEnabled press screenshot scrollIntoViewIfNeeded
  selectOption selectText setInputFiles tap textContent type uncheck waitForElementState waitForSelector`.split(/\s+/),
);

type Send = (
  object: { _type: string },
  method: string,
  params: unknown,
  options: { timeout?: number; signal?: AbortSignal | undefined },
) => unknown;
const cut = new WeakSet();

/** Set while a wait is to take its whole time: a second try, and a file run again unchanged. */
const patient = new AsyncLocalStorage<boolean>();

/** Called each time a browser call of the running check returns. */
const returned = new AsyncLocalStorage<() => void>();

// The frame and selector of a wait that may be given up early: one for an element to be there, on the page itself.
function awaited(object: object, params: unknown): [Frame, string] | undefined {
  const { selector, state } = (params ?? {}) as { selector?: unknown; state?: unknown };
  if (typeof selector !== 'string' || state === 'hidden' || state === 'detached') return undefined;
  // what an iframe still has to do is not seen from here
  if (selector.includes('enter-frame')) return undefined;
  const frame = object as Frame;
  return frame.page().mainFrame() === frame ? [frame, selector] : undefined;
}

// Ends a wait whose locator matches nothing, hidden elements included, on a page at rest: it would only sit out its limit.
async function watch(frame: Frame, selector: string, until: number, end: AbortController, over: AbortSignal) {
  const any = frame.locator(selector.replace(/internal:role=[\w-]+/g, '$&[include-hidden=true]'));
  try {
    while (!over.aborted && until - Date.now() > QUIET) {
      await sleep(LOOK_MS, undefined, { signal: over });
      if ((await any.count()) || !(await rests(frame.page(), until - Date.now())) || (await any.count())) continue;
      end.abort(new Error(GAVE_UP));
      return;
    }
  } catch {
    // in doubt, the wait goes on as long as it would
  }
}

// Every call of the client goes through its connection, with the timeout it ends up with: a passed one or a default.
export function capWaits(browser: Browser): boolean {
  const connection = (browser as unknown as { _connection?: object })._connection;
  const proto = connection && (Object.getPrototypeOf(connection) as { sendMessageToServer?: Send });
  const send = proto?.sendMessageToServer;
  if (!proto || !send) return false;
  if (cut.has(proto)) return true;
  cut.add(proto);
  const capped: Send = function (this: unknown, object, method, params, options) {
    const waits =
      shortWaits.getStore() &&
      (object._type === 'Frame' || object._type === 'ElementHandle') &&
      ELEMENT_CALLS.has(method);
    if (!waits) return send.call(this, object, method, params, options);
    // 0 is no limit at all
    const timeout = Math.min(options.timeout || WAIT_MS, WAIT_MS);
    const found = patient.getStore() ? undefined : awaited(object, params);
    if (!found) return send.call(this, object, method, params, { ...options, timeout });
    const end = new AbortController();
    const over = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, end.signal]) : end.signal;
    const sent = send.call(this, object, method, params, { ...options, timeout, signal }) as Promise<unknown>;
    // what the runner asks while it watches is no progress of the check
    returned.exit(() => void watch(...found, Date.now() + timeout, end, over.signal));
    return sent
      .catch((e: unknown) => {
        // said as the time limit it stands for, with the call log Playwright put under it
        if (end.signal.aborted && e instanceof Error) {
          e.name = 'TimeoutError';
          e.message = e.message.replace(/^[^\n]*/, GAVE_UP).replace(/\n.*operation was aborted.*/, '');
        }
        throw e;
      })
      .finally(() => {
        over.abort();
      });
  };
  proto.sendMessageToServer = function (this: unknown, object, method, params, options) {
    const sent = capped.call(this, object, method, params, options);
    const moved = returned.getStore();
    // a call that failed did not get the check further
    if (moved) void Promise.resolve(sent).then(moved, () => {});
    return sent;
  };
  return true;
}

// Whether a locator waited the whole time and matched no element: what the script asked for is not on the page.
const unmatched = (message: string): boolean =>
  (message.includes(`Timeout ${WAIT_MS}ms exceeded`) || message.includes(GAVE_UP)) &&
  /waiting for (getBy|locator\(|frameLocator\()/.test(message) &&
  !message.includes('resolved to');

// The pages checks open themselves, beside the one they are given. One that a check does not close, because it failed or ran
// out of time before it got there, would stay open for good: they took all the memory of the machine once.
interface Attempt {
  over: boolean;
  own: Set<BrowserContext>;
}
const attempts = new AsyncLocalStorage<Attempt>();
interface Own {
  moved: number; // when it last went to an address
  end: () => Promise<void>; // the real close: a kit's helper may put its own in the context's place
}
const owned = new WeakMap<Browser, Map<BrowserContext, Own>>();

function follow(browser: Browser): void {
  if (owned.has(browser)) return;
  const all = new Map<BrowserContext, Own>();
  owned.set(browser, all);
  const open = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const attempt = attempts.getStore();
    const context = await open(options);
    if (!attempt) return context;
    if (attempt.over) {
      await context.close().catch(() => {});
      throw new Error('the check this page is for is over');
    }
    attempt.own.add(context);
    const own = { moved: Date.now(), end: context.close.bind(context) };
    all.set(context, own);
    context.on('page', (page) => page.on('framenavigated', () => (own.moved = Date.now())));
    context.on('close', () => all.delete(context));
    return context;
  };
}

// Closes what an attempt left open: all of a failed one; of one that passed what stays unused, since a kit's helper may
// keep a page that was closed for the next check.
async function tidy(browser: Browser, attempt: Attempt, ok: boolean, kept: Set<BrowserContext>): Promise<void> {
  attempt.over = true;
  const left = [...(owned.get(browser) ?? [])].filter(
    ([context, own]) => !kept.has(context) && ((!ok && attempt.own.has(context)) || Date.now() - own.moved > QUIET_MS),
  );
  await Promise.all(left.map(([, own]) => own.end().catch(() => {})));
}

const text = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).split('\n').slice(0, 6).join(' ').slice(0, 500);
const show = (v: unknown) =>
  (typeof v === 'string' ? v : inspect(v, { depth: 5, breakLength: Infinity })).slice(0, 600);

function same(actual: unknown, wanted: unknown): void {
  if (inspect(actual, { depth: 9, sorted: true }) !== inspect(wanted, { depth: 9, sorted: true }))
    throw new Error(`${show(actual)}, not ${show(wanted)}`);
}

// Runs in the page, as text: what tests this file has no browser types.
const OFFERED = `(() => {
  const seen = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const layers = [...document.querySelectorAll('[role=dialog],[role=alertdialog],[role=menu],[role=listbox]')];
  const layer = layers.findLast(seen);
  const kinds = 'button,a[href],input,select,textarea,[role=button],[role=menuitem],[role=tab],[role=option],[role=switch]';
  const all = [...(layer ?? document.body).querySelectorAll(kinds)].filter(seen);
  // the page's own content ahead of the menus every page has
  const own = all.filter((e) => e.closest('main') && !e.closest('nav'));
  const found = [...own, ...all].map((e) => {
    const name = e.getAttribute('aria-label') || e.textContent || e.getAttribute('placeholder') || e.title || '';
    return (e.getAttribute('role') ?? e.tagName.toLowerCase()) + ' "' + name.replace(/\\s+/g, ' ').trim().slice(0, 40) + '"';
  });
  const where = location.pathname + (layer ? ', in the open ' + layer.getAttribute('role') : '');
  return where + ': ' + [...new Set(found)].join(', ');
})()`;

// What can be used on the page by its names, in the open dialog or menu if there is one: the right name for a wrong selector.
export async function offered(page: Page): Promise<string> {
  const names = await within(page.evaluate<string>(OFFERED), 2000).catch(() => '');
  return names.length > OFFERS ? `${names.slice(0, OFFERS)}...` : names;
}

// Waits for an element are short; a page load keeps its own time, as the help says.
export function limitWaits(context: BrowserContext): void {
  context.setDefaultTimeout(WAIT_MS);
  context.setDefaultNavigationTimeout(LIMIT_MS);
}

class LateError extends Error {}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new LateError(`not done after ${ms / 1000} s`));
    }, ms);
  });
  return Promise.race([work, late]).finally(() => {
    clearTimeout(timer);
  });
}

// Runs a check: `ms` counts from the last browser call of it that returned, and CAP times that is all it gets.
function stalling<T>(work: () => Promise<T>, ms: number): { running: Promise<T>; ended: Promise<T> } {
  const timers: NodeJS.Timeout[] = [];
  let moved = (): void => {};
  const late = new Promise<never>((_resolve, reject) => {
    const after = (wait: number, why: string) => {
      const timer = setTimeout(() => {
        reject(new LateError(`not done after ${wait / 1000} s${why}`));
      }, wait);
      timers.push(timer);
      return timer;
    };
    const stall = after(ms, ' without a browser call returning');
    after(ms * CAP, ', the most a check gets');
    moved = () => void stall.refresh();
  });
  const running = returned.run(() => moved(), work);
  const ended = Promise.race([running, late]).finally(() => {
    for (const timer of timers) clearTimeout(timer);
  });
  return { running, ended };
}

// Which line of the file a check that ran out of time was at. Its pages are closed by now, so the call it sat in has failed,
// and says where it was made.
export async function stuckAt(late: Promise<unknown>, path: string): Promise<string> {
  const e = await within(late, STUCK_MS).catch((why: unknown) => why);
  const frame = e instanceof Error ? e.stack?.split('\n').find((line) => line.includes(path)) : undefined;
  const line = Number(frame?.match(/:(\d+):\d+\)?$/)?.[1]);
  if (!line) return '';
  const code = readFileSync(path, 'utf8').split('\n')[line - 1]?.trim().slice(0, 160);
  return `, at line ${line}: ${code}`;
}

async function cases(file: CheckFile, only: string[]): Promise<Case[]> {
  const all: Case[] = [];
  const leads = new Map<string, Case>(); // the first with the same code: its widths, languages and repeats come after it
  let n = 0;
  await file.default((name, run, options = {}) => {
    n++;
    if (only.length && !only.some((part) => name.includes(part))) return;
    const code = run.toString();
    let first: Case | undefined; // on the first app, ahead of the ones it is compared with
    for (const app of options.apps ?? Object.keys(file.apps)) {
      if (!file.apps[app]) throw new Error(`${name}: there is no app "${app}" in apps`);
      const after = first ?? leads.get(code);
      const c: Case = { ...options, n, name, run, app, key: `${app} ${options.as ?? ''}`, ...(after ? { after } : {}) };
      first ??= c;
      if (!leads.has(code)) leads.set(code, c);
      all.push(c);
    }
  });
  if (!all.length)
    throw new Error(only.length ? `no check has ${only.join(' or ')} in its name` : 'the file has no checks');
  return all;
}

/** Runs the checks of `path` and prints their table; `pool` holds the pages from run to run. */
export async function runChecks(
  browser: Browser,
  pool: Pool,
  {
    path,
    only,
    out,
    go,
    pace,
    log,
    loads,
    stall = LIMIT_MS,
  }: Pick<Tools, 'go' | 'pace'> & {
    path: string;
    only: string[];
    out: string;
    log: (line: string) => void;
    loads?: ReturnType<typeof loadTracker>;
    stall?: number; // a test's shorter limit
  },
): Promise<void> {
  const file = (await import(`${pathToFileURL(path).href}?at=${Date.now()}`)) as CheckFile;
  if (typeof file.apps !== 'object' || typeof file.open !== 'function' || typeof file.default !== 'function')
    throw new Error(CHECK_HELP);
  const all = await cases(file, only);
  follow(browser);
  if (!capWaits(browser))
    log(`This Playwright takes no limit: a longer \`timeout\` than ${WAIT_MS / 1000} s holds as written.`);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const since = Date.now();
  const spent: Spent = { opening: 0, back: 0, passed: 0, failed: 0, pictures: 0 };

  const close = async (tab: Tab) => {
    pool.tabs = pool.tabs.filter((t) => t !== tab);
    await tab.page
      .context()
      .close()
      .catch(() => {});
  };
  // pages opened another way are of no use
  const opened = `${file.open.toString()} ${JSON.stringify(file.apps)}`;
  if (pool.open !== opened) await Promise.all(pool.tabs.map(close));
  pool.open = opened;

  const tabs = new Set(pool.tabs.map((t) => t.page.context())); // the ones it is for `close` to end
  const openTab = async (c: Case): Promise<Tab> => {
    const got = await entering.run(true, () => file.open(browser, file.apps[c.app] ?? '', c.as ?? ''));
    const page = 'page' in got ? got.page : got;
    limitWaits(page.context());
    tabs.add(page.context());
    const tab: Tab = { page, key: c.key, home: page.url(), used: false, problems: [] };
    page.on('pageerror', (e) => tab.problems.push(`uncaught ${text(e)}`));
    page.on('console', (m) => {
      // what the check itself blocks is no problem of the app
      if (m.type() === 'error' && !m.text().includes('ERR_BLOCKED_BY_CLIENT'))
        tab.problems.push(`console ${m.text().split('\n')[0]?.slice(0, 200)}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 500) tab.problems.push(`${r.status()} ${r.request().method()} ${r.url().slice(0, 160)}`);
    });
    return tab;
  };
  const tools = (c: Case, page: Page, pictures: Picture[]): Tools => {
    const shoot = async (on: Page, label: string) => {
      const picture = join(out, `${c.n}-${c.app}-${pictures.length + 1}.jpg`);
      await on.screenshot({ path: picture, type: 'jpeg', quality: 70, timeout: 8000 });
      pictures.push({ file: picture, title: `${c.name}${label ? ` · ${label}` : ''} · ${c.app}`, bad: false });
    };
    return {
      app: c.app,
      url: file.apps[c.app] ?? '',
      as: c.as ?? '',
      go,
      pace,
      assert,
      same,
      // a fixed wait on a page of this runner ends as soon as the page is at rest
      settle: (on) => on.waitForTimeout(REST_MS),
      shot: (label) => shoot(page, label),
      sizes: (on, options) =>
        sizes(on, { shot: (label) => shoot(on, label), say: (line) => log(`       ${c.name}: ${line}`), ...options }),
    };
  };
  // The page as `open` left it: a new one when it was never used or cannot be brought back.
  const ready = async (c: Case, tab: Tab | undefined): Promise<Tab> => {
    const start = Date.now();
    if (tab && !c.fresh) {
      try {
        if (tab.used && file.reset) await within(file.reset(tab.page, tools(c, tab.page, [])), LIMIT_MS);
        else if (tab.used) {
          await tab.page.goto(tab.home, { waitUntil: 'load' });
          await tab.page.waitForTimeout(REST_MS);
        }
        return tab;
      } catch {
        // opened again below
      } finally {
        spent.back += Date.now() - start;
      }
    }
    if (tab) await close(tab);
    const opening = Date.now();
    return within(openTab(c), LIMIT_MS * 2).finally(() => (spent.opening += Date.now() - opening));
  };
  type Tried = Promise<[Outcome, Tab | undefined]>;
  const attempt = async (c: Case, before: Tab | undefined, slow: boolean, limit: number): Tried => {
    const mine: Attempt = { over: false, own: new Set() };
    const got = await attempts.run(mine, () => tried(c, before, slow, limit));
    await tidy(browser, mine, got[0].ok, tabs);
    if (got[0].late) got[0].said += await stuckAt(got[0].late, path);
    return got;
  };
  const tried = async (c: Case, before: Tab | undefined, slow: boolean, limit: number): Tried => {
    const pictures: Picture[] = [];
    let tab: Tab | undefined;
    let start = Date.now();
    let ok = true;
    let said = '';
    let offers: string | undefined;
    let running: Promise<unknown> | undefined;
    let late = false;
    let lost = false;
    let unfound = false;
    try {
      tab = await ready(c, before);
      const { page } = tab;
      tab.used = true;
      tab.problems.length = 0;
      limitWaits(page.context());
      if (slow) await pace(page, 1);
      start = Date.now();
      const run = stalling(
        () => patient.run(slow || whole, () => shortWaits.run(true, async () => c.run(page, tools(c, page, pictures)))),
        limit,
      );
      running = run.running;
      const answer = await run.ended;
      if (answer !== undefined) said = show(answer);
    } catch (e) {
      ok = false;
      late = e instanceof LateError;
      said = tab ? text(e) : `the page did not open: ${text(e)}`;
      const missed = late || /waiting for|strict mode/.test(said);
      lost = missed || !tab || e instanceof TypeError || e instanceof ReferenceError;
      unfound = !!tab && e instanceof Error && unmatched(e.message);
      if (tab && missed) offers = await offered(tab.page);
    }
    const ms = Date.now() - start;
    if (tab) spent[ok ? 'passed' : 'failed'] += ms;
    const drawing = Date.now();
    if (tab) {
      await tools(c, tab.page, pictures)
        .shot('')
        .catch(() => {});
      const last = pictures.at(-1);
      if (last) last.bad = !ok;
      spent.pictures += Date.now() - drawing;
    }
    const problems = [...new Set(tab?.problems)];
    // what a failed check or the real clock leaves behind is nothing for the next one
    if (tab && (!ok || slow)) {
      await close(tab);
      tab = undefined;
    }
    const more = {
      ...(offers ? { offers } : {}),
      ...(late && running ? { late: running } : {}),
      ...(lost ? { lost } : {}),
      ...(unfound ? { unfound } : {}),
    };
    return [{ ok, said, ms, problems, pictures, ...more }, tab];
  };

  type Final = Outcome & { again?: string; skipped?: boolean };
  const done = new Map<Case, Final>();
  const groups = Map.groupBy(all, (c) => c.n);
  const report = (n: number) => {
    const group = groups.get(n) ?? [];
    const said = group.flatMap((c) => {
      const o = done.get(c);
      return o ? [{ c, o }] : [];
    });
    // what did not run at all is named together at the end
    if (said.length < group.length || said.every(({ o }) => o.skipped)) return;
    const words = said.map(({ c, o }) => ({
      app: c.app,
      text: [
        o.skipped ? 'NOT RUN' : o.ok ? '' : o.unfound ? 'NO MATCH' : 'FAILED',
        o.said,
        o.again,
        ...o.problems.slice(0, 3),
      ]
        .filter(Boolean)
        .join(' | '),
    }));
    const verdict = said.every(({ o }) => o.ok)
      ? 'ok    '
      : said.some(({ o }) => !o.ok && !o.skipped && !o.unfound)
        ? 'FAILED'
        : said.some(({ o }) => o.unfound)
          ? 'NO MATCH'
          : 'PARTLY';
    const title = `${verdict} ${group[0]?.name}`;
    if (new Set(words.map((w) => w.text)).size === 1) {
      log(
        `${title}${words[0]?.text ? `: ${words[0].text}` : ''}${words.length > 1 ? `  (${words.map((w) => w.app).join(' = ')})` : ''}`,
      );
      return;
    }
    log(`${title}  (${words.map((w) => w.app).join(' and ')} differ)`);
    for (const w of words) log(`         ${w.app}: ${w.text || 'ok'}`);
  };
  const finish = (c: Case, outcome: Final) => {
    done.set(c, outcome);
    report(c.n);
  };
  const failures: [Case, Outcome][] = [];
  let failed = 0;
  const waiting = [...all];
  const working = new Map<string, number>();
  const told = new Set<string>();
  const asked = readFileSync(path, 'utf8');
  const whole = pool.stopped === asked;
  delete pool.stopped;
  let row = 0; // failures since a check last passed
  let stop = false; // for all workers: one that still passes a check must not go on alone
  const again = async (c: Case, first: Outcome): Promise<Outcome> => {
    const [second, rest] = await attempt({ ...c, fresh: true }, undefined, true, stall);
    if (rest) await close(rest);
    delete second.unfound; // after two tries it is a result
    finish(c, {
      ...second,
      again: second.ok ? `passed on a new page at the real clock; before: ${first.said}` : 'failed twice',
    });
    return second;
  };
  // What a check does not find its other widths, languages and apps would only wait for too, so they come after it. One that
  // failed for what it saw holds nothing back: that is quick, and the others tell where it is so.
  const cleared = new Map<Case, number>(); // the ones others may follow, with the time they took
  const held = new Map<Case, Case>(); // did not run, and the one that failed ahead of them
  const hold = (c: Case) => {
    for (const next of waiting.filter((w) => w.after === c)) {
      waiting.splice(waiting.indexOf(next), 1);
      held.set(next, held.get(c) ?? c);
      finish(next, { ok: false, said: '', ms: 0, problems: [], pictures: [], skipped: true });
      hold(next);
    }
  };
  // The app it is compared with gets a few times what the first one needed: often it cannot do the same, and only waits.
  const limitOf = (c: Case): number => {
    const took = c.after?.n === c.n ? cleared.get(c.after) : undefined;
    // never under one whole wait for an element, which is what tells that it is not there
    return whole || took === undefined ? stall : Math.min(stall, Math.max(WAIT_MS * 1.5, took * 4));
  };
  let wake = Promise.withResolvers<void>();
  const settled = () => {
    wake.resolve();
    wake = Promise.withResolvers<void>();
  };
  const work = async () => {
    let tab: Tab | undefined;
    while (waiting.length && !stop) {
      const free = waiting.filter((c) => whole || !c.after || cleared.has(c.after));
      if (!free.length) {
        await wake.promise; // the ones ahead are still running
        continue;
      }
      // the same page as long as it has checks; then the kind of page with the most left for each worker on it
      const share = (key: string) => waiting.filter((c) => c.key === key).length / (1 + (working.get(key) ?? 0));
      const next =
        free.find((c) => c.key === tab?.key) ?? free.reduce((best, c) => (share(c.key) > share(best.key) ? c : best));
      waiting.splice(waiting.indexOf(next), 1);
      if (tab?.key !== next.key) {
        const kept = pool.tabs.findIndex((t) => t.key === next.key);
        const [found] = kept === -1 ? [] : pool.tabs.splice(kept, 1);
        if (tab) pool.tabs.push(tab);
        tab = found;
        // one that no check waits for makes room, and a kit's helper can open the next page in it
        const over = pool.tabs.length > KEPT - AT && pool.tabs.find((t) => !waiting.some((c) => c.key === t.key));
        if (over) await close(over);
      }
      working.set(next.key, (working.get(next.key) ?? 0) + 1);
      const [first, left] = await attempt(next, tab, next.slow ?? false, limitOf(next));
      // The unchanged file again, or a locator that found its element on the first app: what is not there is a failure now.
      if (whole || (next.after?.n === next.n && done.get(next.after)?.ok)) delete first.unfound;
      tab = left;
      working.set(next.key, (working.get(next.key) ?? 1) - 1);
      if (first.ok || !first.lost) cleared.set(next, first.ok ? first.ms : LIMIT_MS);
      if (first.ok) {
        row = 0;
        finish(next, first);
      } else {
        row++;
        // with one round left there is nothing to save
        if (row >= ROW && waiting.length > MOST_AT && !whole) stop = true;
        // a second try would only wait as long again; a run of the unchanged file gives it one
        if (!first.unfound) log(`       ${next.name} (${next.app}) failed once: ${first.said}`);
        // one that stays open has its own line beside what the page had
        if (first.unfound) finish(next, first);
        if (first.offers && !told.has(first.offers)) log(`         the page had ${first.offers}`);
        told.add(first.offers ?? '');
        failed++;
        if (first.unfound) {
          hold(next);
        } else if (stop || whole || cleared.has(next) || !waiting.some((c) => c.after === next))
          failures.push([next, first]);
        else {
          const second = await again(next, first);
          if (second.ok) cleared.set(next, second.ms);
          else hold(next);
        }
      }
      settled();
    }
    settled();
    if (tab) pool.tabs.push(tab);
  };
  await Promise.all(Array.from({ length: Math.min(AT, all.length) }, work));
  const left = waiting.length;
  for (const c of waiting) finish(c, { ok: false, said: '', ms: 0, problems: [], pictures: [], skipped: true });
  if (left || held.size || [...done.values()].some((o) => o.unfound)) pool.stopped = asked;
  // the same file run again is meant to be tried in full
  const mistaken = !whole && (left > 0 || failed > Math.max(FEW, (all.length - held.size) / 2));
  // Many that fail with the same words have one cause: the first one speaks for them, unless it passes now.
  const alike = [...Map.groupBy(failures, ([, first]) => first.said).values()];
  const queue = alike.flatMap((group) => (group.length > FEW ? [group] : group.map((one) => [one])));
  const retry = async () => {
    for (let group = queue.shift(); group; group = queue.shift()) {
      const [one, ...others] = group;
      if (!one) continue;
      if (mistaken) {
        for (const [c, first] of group) finish(c, { ...first, again: 'not run again' });
        continue;
      }
      if ((await again(...one)).ok) queue.push(...others.map((other) => [other]));
      else
        for (const [c, first] of others)
          finish(c, {
            ...first,
            again: `not run again: "${one[0].name}" failed twice, the first time with the same words`,
          });
    }
  };
  await Promise.all(Array.from({ length: AT }, retry));
  await Promise.all(pool.tabs.slice(0, Math.max(0, pool.tabs.length - KEPT)).map(close));

  const named = (which: (o: Final) => boolean): string =>
    [...groups.values()]
      .flatMap((group) => {
        const those = group.filter((c) => done.get(c) && which(done.get(c) as Final));
        return those.length ? [`${group[0]?.name} (${those.map((c) => c.app).join(', ')})`] : [];
      })
      .join('; ');
  const wrong = named((o) => !o.ok && !o.skipped && !o.unfound);
  const unfound = named((o) => o.unfound ?? false);
  const pictures = all.flatMap((c) => done.get(c)?.pictures ?? []);
  if (left)
    log(
      `STOPPED: ${ROW} checks failed in a row, so ${left} did not run and their claims are still open. Likely a mistake in the file (a selector, a login, an address): fix it and run it again. If it is the app that fails, run the file again unchanged, and all of them run. Not run: ${named((o) => o.skipped ?? false)}`,
    );
  else if (mistaken)
    log(
      'Most checks failed, which is likely a mistake in the file (a selector, a login, an address): fix it and run them again.',
    );
  for (const [ahead, those] of Map.groupBy(held.keys(), (c) => held.get(c) as Case))
    log(
      `NOT RUN: ${those.length} that do the same as "${ahead.name}" (${ahead.app}), which did not get through: ${[...new Set(those.map((c) => `${c.name} (${c.app})`))].join('; ')}. Fix that one, then run them by name. If it is the app that fails, run them by name with the file unchanged: then all of them run.`,
    );
  if (unfound)
    log(
      `NO MATCH says nothing about its claim yet, which is still open: fix the locator from what the page had and run it by name. If it is the app that lacks it, run the same file again unchanged: then it is tried twice and FAILED. No match: ${unfound}`,
    );
  const repeats = await loads?.told();
  if (repeats) log(repeats);
  const made = await draw(browser, pictures, out);
  const nomatch = [...done.values()].filter((o) => o.unfound).length;
  log(
    `${all.length - [...done.values()].filter((o) => !o.ok).length} of ${all.length} runs ok in ${((Date.now() - since) / 1000).toFixed(0)} s.${nomatch ? ` ${nomatch} no match.` : ''}${left + held.size ? ` ${left + held.size} not run.` : ''}${wrong ? ` Failed: ${wrong}` : ''}`,
  );
  const [opening, back, passed, lost, drawing] = [
    spent.opening,
    spent.back,
    spent.passed,
    spent.failed,
    spent.pictures,
  ].map((ms) => (ms / 1000).toFixed(0));
  log(
    `Time, of ${Math.min(AT, all.length)} at once: opening pages ${opening} s, back to the start ${back} s, checks that passed ${passed} s, that failed ${lost} s, pictures ${drawing} s.`,
  );
  log(`Look at every sheet, a failed check has a red title (single pictures in ${out}):\n${made.join('\n')}`);
}

async function draw(browser: Browser, pictures: Picture[], out: string): Promise<string[]> {
  const context: BrowserContext = await browser.newContext({ viewport: { width: SHEET_WIDTH, height: 400 } });
  try {
    const page = await context.newPage();
    const made: string[] = [];
    const html = grids(pictures, (f) => `data:image/jpeg;base64,${readFileSync(f, 'base64')}`);
    for (const [i, sheet] of html.entries()) {
      await page.setContent(sheet, { waitUntil: 'load' });
      const path = join(out, `sheet_${i + 1}.jpg`);
      await page.screenshot({ path, type: 'jpeg', quality: 80, fullPage: true });
      made.push(path);
    }
    return made;
  } finally {
    await context.close();
  }
}
