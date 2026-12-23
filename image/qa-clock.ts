// The clock of the pages QA opens: it runs faster than the wall's, so a step doesn't sit through an animation or a
// debounce. Timers, frames, event times and the page's own clock keep in step with each other.
import type { BrowserContext, Page } from 'playwright';

export const RATE = 5;
type Timer = (run: unknown, ms?: number, ...args: unknown[]) => unknown;
type OnFrame = (run: (t: number) => void) => unknown;
interface Clocked {
  qaClock?: (rate: number) => void;
  performance: { now: () => number };
  requestAnimationFrame: OnFrame;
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
  page.requestAnimationFrame = (run) =>
    frame((t) => {
      run(at(t));
    });
  for (const name of ['setTimeout', 'setInterval'] as const) {
    const start: Timer = page[name].bind(page);
    page[name] = (run, ms = 0, ...args) => start(run, ms < LONG[name] ? ms / rate : ms, ...args);
  }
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

const rates = new WeakMap<Page, (rate: number) => Promise<void>>();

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
  const open = new Set<unknown>();
  page.on('request', (r) => open.add(r));
  page.on('requestfinished', (r) => open.delete(r));
  page.on('requestfailed', (r) => open.delete(r));
  const set = async (next: number) => {
    rate = next;
    await cdp.send('Animation.setPlaybackRate', { playbackRate: rate });
    await page.addInitScript(speedUp, rate);
    await page.evaluate(speedUp, rate);
  };
  rates.set(page, set);
  // a fixed wait gets shorter too, but not than the answers it was there for
  page.waitForTimeout = async (ms) => {
    const until = Date.now() + ms;
    await wait(ms / rate);
    while (open.size > 0 && Date.now() < until) await wait(20);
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
