// The clock of the pages QA opens: it runs faster than the wall's, so a step doesn't sit through an animation or a
// debounce, and a fixed wait ends when nothing is left to happen. Timers, frames, event times and the page's own clock keep in step with each other.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserContext, Page } from 'playwright';

export const RATE = 20; // an animation is a handful of frames then; faster than that wins nothing more
type Timer = (run: unknown, ms?: number, ...args: unknown[]) => unknown;
type OnFrame = (run: (t: number) => void) => unknown;
interface Moving {
  playState: string;
  effect: { getComputedTiming: () => { endTime?: unknown } } | null;
}
interface Clocked {
  qaClock?: (rate: number) => void;
  qaRest?: (ms: number, quiet?: number) => Promise<boolean>;
  MutationObserver: new (seen: () => void) => {
    observe: (what: unknown, how: Record<string, boolean>) => void;
    disconnect: () => void;
  };
  performance: { now: () => number };
  requestAnimationFrame: OnFrame;
  cancelAnimationFrame: (id: unknown) => void;
  clearTimeout: (id: unknown) => void;
  clearInterval: (id: unknown) => void;
  document?: { getAnimations: () => Moving[] };
  setTimeout: Timer;
  setInterval: Timer;
  Event: { prototype: object };
}

/** Runs inside the page, so it uses nothing from this file. */
export function speedUp(first: number, page = globalThis as unknown as Clocked): void {
  if (page.qaClock) {
    page.qaClock(first);
    return;
  }
  // a request's time limit, a poll: those are about the world outside the page, and stay as they are
  const LONG = { setTimeout: 5000, setInterval: 1000 };
  const STILL = 150; // a worker's answer or a render may still come within it
  const real = page.performance.now.bind(page.performance);
  let rate = first;
  let since = real();
  let from = since;
  const at = (t: number) => from + (t - since) * (t < since ? 1 : rate);
  page.qaClock = (next) => {
    const now = real();
    from = at(now);
    since = now;
    rate = next;
  };
  page.performance.now = () => at(real());
  const frame: OnFrame = page.requestAnimationFrame.bind(page);
  const due = new Map<unknown, number>(); // what the page still has to run, and when; a frame is always soon
  page.requestAnimationFrame = (run) => {
    const id = frame((t) => {
      due.delete(`frame ${String(id)}`);
      run(at(t));
    });
    due.set(`frame ${String(id)}`, 0);
    return id;
  };
  const later: Timer = page.setTimeout.bind(page);
  const every: Timer = page.setInterval.bind(page);
  page.setTimeout = (run, ms = 0, ...args) => {
    const wait = ms < LONG.setTimeout ? ms / rate : ms;
    const id = later(
      (...given: unknown[]) => {
        due.delete(id);
        if (typeof run === 'function') Reflect.apply(run, page, given);
      },
      wait,
      ...args,
    );
    due.set(id, real() + wait);
    return id;
  };
  page.setInterval = (run, ms = 0, ...args) => {
    const wait = ms < LONG.setInterval ? ms / rate : ms;
    const id = every(
      (...given: unknown[]) => {
        due.set(id, real() + wait);
        if (typeof run === 'function') Reflect.apply(run, page, given);
      },
      wait,
      ...args,
    );
    due.set(id, real() + wait);
    return id;
  };
  for (const [name, key] of [
    ['clearTimeout', ''],
    ['clearInterval', ''],
    ['cancelAnimationFrame', 'frame '],
  ] as const) {
    const clear = page[name].bind(page);
    page[name] = (id) => {
      due.delete(key ? key + String(id) : id);
      clear(id);
    };
  }
  // Waits `ms`, or until nothing is due before then and it has stayed so for a moment: true then.
  // With `quiet`, that long, and nothing on the page may change or move at all: a spinner says something is still coming.
  page.qaRest = async (ms, quiet) => {
    const until = real() + ms;
    let still = real();
    const changes = quiet ? new page.MutationObserver(() => (still = real())) : undefined;
    changes?.observe(page.document, { subtree: true, childList: true, attributes: true, characterData: true });
    try {
      while (real() < until) {
        const moving = page.document
          ?.getAnimations()
          .some((a) => a.playState === 'running' && (quiet || a.effect?.getComputedTiming().endTime !== Infinity));
        if (moving || [...due.values()].some((t) => t < until)) still = real();
        if (real() - still >= (quiet ?? STILL)) return true;
        await new Promise((done) => {
          later(done, 20);
        });
      }
      return false;
    } finally {
      changes?.disconnect();
    }
  };
  const time = Object.getOwnPropertyDescriptor(page.Event.prototype, 'timeStamp');
  if (time) {
    const get = Reflect.get(time, 'get') as () => number;
    Object.defineProperty(page.Event.prototype, 'timeStamp', {
      ...time,
      get(this: Event) {
        return at(Reflect.apply(get, this, []));
      },
    });
  }
}

const SHORT = 400; // the gap of a double click, a moment within a motion: these are meant as they are
const STREAM = 10_000; // a request open for longer is a stream
const LOAD_MS = 30_000; // Playwright's own limit for a load
export const QUIET = 1000; // how long nothing has happened on a page before a wait on it is given up
const rates = new WeakMap<Page, (rate: number) => Promise<void>>();
const resting = new WeakMap<Page, (ms: number) => Promise<boolean>>();

/** Set while a page is being opened: an address the server fails on then throws instead of showing its error page. */
export const entering = new AsyncLocalStorage<boolean>();

/** Whether the page stayed at rest for QUIET: nothing asked, received, changed, moving, or due within `ms`. */
export async function rests(page: Page, ms: number): Promise<boolean> {
  return (await resting.get(page)?.(ms)) ?? false;
}

/** Sets how fast a page's clock runs, here and after its next load; 1 is the wall's. */
export async function pace(page: Page, rate: number): Promise<void> {
  const set = rates.get(page);
  if (!set) throw new Error('open the page with the browser of this session (browser.newContext) to set its pace');
  await set(rate);
}

async function clocked(page: Page, first: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Animation.enable'); // CSS transitions and animations
  const wait = page.waitForTimeout.bind(page);
  let rate = first;
  const open = new Map<unknown, number>();
  let held = false; // a pressed button: how long is what the page looks at
  for (const [name, down] of [
    ['down', true],
    ['up', false],
  ] as const) {
    const press = page.mouse[name].bind(page.mouse);
    page.mouse[name] = async (options) => {
      held = down;
      await press(options);
    };
  }
  page.on('request', (r) => {
    if (r.resourceType() !== 'eventsource') open.set(r, Date.now());
  });
  let answers = 0;
  const answered = (r: unknown) => {
    open.delete(r);
    answers++;
  };
  page.on('requestfinished', answered);
  page.on('requestfailed', answered);
  const goto = page.goto.bind(page);
  page.goto = async (url, options) => {
    const response = await goto(url, options);
    if (entering.getStore() && response && response.status() >= 500)
      throw new Error(`the server answered ${response.status()} for ${url}`);
    return response;
  };
  // what a page is to become may be a load away: it keeps Playwright's own time, not the short one of an element
  const until = page.waitForFunction.bind(page) as (...args: unknown[]) => ReturnType<Page['waitForFunction']>;
  page.waitForFunction = ((fn: unknown, arg?: unknown, options?: object) =>
    until(fn, arg, { timeout: LOAD_MS, ...options })) as Page['waitForFunction'];
  let received = 0; // what reached the page: answers, parts of them, messages of its sockets and event streams
  await cdp.send('Network.enable');
  for (const event of [
    'Network.requestWillBeSent',
    'Network.dataReceived',
    'Network.loadingFinished',
    'Network.webSocketFrameReceived',
    'Network.eventSourceMessageReceived',
  ] as const)
    cdp.on(event, () => received++);
  const asked = () => [...open.values()].some((t) => Date.now() - t < STREAM);
  resting.set(page, async (ms) => {
    const before = received;
    if (asked()) return false;
    const still = await page
      .evaluate(([t, quiet]) => (globalThis as unknown as Clocked).qaRest?.(t, quiet), [ms, QUIET] as const)
      .catch(() => false); // a page that is loading another address
    return still === true && received === before && !asked();
  });
  const set = async (next: number) => {
    rate = next;
    await cdp.send('Animation.setPlaybackRate', { playbackRate: rate });
    await page.addInitScript(speedUp, rate);
    await page.evaluate(speedUp, rate);
  };
  rates.set(page, set);
  // A fixed wait is there for what comes: it ends once the page is at rest and its requests are answered.
  page.waitForTimeout = async (ms) => {
    if (held || ms <= SHORT) return wait(ms / rate);
    const start = Date.now();
    const left = () => ms - (Date.now() - start);
    let before;
    do {
      before = answers;
      const time = Math.max(0, asked() ? left() : ms / rate - (Date.now() - start));
      // a page that is loading another address has no answer
      await page.evaluate((t) => (globalThis as unknown as Clocked).qaRest?.(t), time).catch(() => wait(100));
      // what came in meanwhile may set more off
    } while ((asked() || answers !== before) && left() > 0);
  };
  await set(rate);
}

/** Every page the context opens from now on has the fast clock. */
export function clock(context: BrowserContext): BrowserContext {
  const open = context.newPage.bind(context);
  context.newPage = async () => {
    const page = await open();
    await clocked(page, RATE);
    return page;
  };
  return context;
}
