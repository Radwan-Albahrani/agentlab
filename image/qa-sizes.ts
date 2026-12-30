// One page at several window sizes and colour schemes: loaded once and resized, not loaded once for each. Also tells a
// script that loads the same address again only for another size or scheme. `check` and `page` give it as `sizes`; a
// `qa-browser run` script imports it from here.
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { BrowserContext, Page } from 'playwright';

export type Scheme = 'light' | 'dark';
export interface At {
  width: number;
  height: number;
  scheme: Scheme | undefined;
}
export interface SizesOptions<R> {
  widths: (number | [width: number, height: number])[];
  height?: number;
  schemes?: Scheme[];
  open: () => Promise<unknown>; // loads the address and brings the page to the state to look at
  look?: (at: At) => R | Promise<R>; // measures only: what it changes stays for the next size
  shot?: (label: string) => Promise<unknown>;
  say?: (line: string) => void;
}
export interface Looked<R> extends At {
  result: R | undefined;
}

const ALSO_LOADS = 3; // loads for another size alone before a script is told of `sizes`
const STILL_MS = 3000; // the longest wait for a resized page to hold still

// Where everything is and what colour it is, as text: runs in the page.
const LAYOUT = `(async () => {
  await document.fonts.ready;
  const out = [document.body.innerText];
  for (const e of document.body.querySelectorAll('*')) {
    const r = e.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    const s = getComputedStyle(e);
    out.push([e.tagName, Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height), s.color, s.backgroundColor].join());
  }
  return out.join(';');
})()`;

// pages `sizes` is loading itself, which are not the script's repeats
const sizing = new WeakSet<Page>();

async function still(page: Page): Promise<string> {
  const end = Date.now() + STILL_MS;
  let layout = await page.evaluate<string>(LAYOUT);
  while (Date.now() < end) {
    await sleep(100);
    const next = await page.evaluate<string>(LAYOUT);
    if (next === layout) break;
    layout = next;
  }
  return layout;
}

const named = ({ width, height, scheme }: At) => `${width}x${height}${scheme ? ` ${scheme}` : ''}`;

export async function sizes<R>(
  page: Page,
  { widths, height, schemes, open, look, shot, say = console.log }: SizesOptions<R>,
): Promise<Looked<R>[]> {
  const tall = height ?? page.viewportSize()?.height ?? 900;
  // widest first: a page that read its size at load then differs most from a load at the narrowest
  const all: At[] = widths
    .map((w) => (typeof w === 'number' ? { width: w, height: tall } : { width: w[0], height: w[1] }))
    .sort((a, b) => b.width - a.width)
    .flatMap((size) => (schemes ?? [undefined]).map((scheme) => ({ ...size, scheme })));
  const set = async ({ width, height: h, scheme }: At) => {
    await page.setViewportSize({ width, height: h });
    if (scheme) await page.emulateMedia({ colorScheme: scheme });
  };
  const see = async (at: At) => {
    const layout = await still(page);
    return { layout, result: await look?.(at) };
  };
  const picture = (at: At) => shot?.(named(at));
  const load = async (at: At) => {
    await set(at);
    await open();
    return see(at);
  };
  const [first, ...rest] = all;
  const last = all.at(-1);
  if (!first || !last) return [];
  const seen = new Map<At, Awaited<ReturnType<typeof see>>>();
  const keep = async (at: At, what: Awaited<ReturnType<typeof see>>) => {
    seen.set(at, what);
    await picture(at);
  };
  sizing.add(page);
  try {
    await keep(first, await load(first));
    if (rest.length) {
      // ahead of the rest: the narrowest resized against a load there, so a page that can't be resized costs no extra
      await set(last);
      const resized = await see(last);
      const loaded = await load(last);
      const follows = isDeepStrictEqual(resized, loaded);
      await keep(last, loaded);
      if (!follows)
        say(
          `sizes: loaded at ${named(last)} the page is not what it was resized to (it reads its size or scheme at load, or changes by itself), so every size is loaded anew`,
        );
      for (const at of rest.slice(0, -1)) {
        if (follows) await set(at);
        await keep(at, follows ? await see(at) : await load(at));
      }
    }
    const same = [...seen].some(([at, a], i) =>
      [...seen].some(
        ([other, b], j) => i < j && at.width === other.width && at.height === other.height && a.layout === b.layout,
      ),
    );
    if (same)
      say('sizes: light and dark look the same here: an app that keeps its own theme needs it set in `open` or `look`');
    return all.map((at) => ({ ...at, result: seen.get(at)?.result }));
  } finally {
    sizing.delete(page);
  }
}

/** Counts the loads of an address that was loaded already, only at another size or colour scheme. */
export function loadTracker(): { follow: (context: BrowserContext) => void; told: () => Promise<string> } {
  const seen = new Map<string, Set<string>>();
  const pending: Promise<void>[] = [];
  let again = 0;
  const note = async (page: Page) => {
    const [address, window] = await page.evaluate<[string, string]>(
      `[location.href + ' ' + navigator.language, innerWidth + 'x' + innerHeight + matchMedia('(prefers-color-scheme: dark)').matches]`,
    );
    const windows = seen.get(address) ?? new Set();
    if (windows.size && !windows.has(window)) again++;
    seen.set(address, windows.add(window));
  };
  return {
    follow: (context) => {
      context.on('page', (page) => {
        page.on('load', () => {
          // a page that is gone by now tells nothing
          if (!sizing.has(page)) pending.push(note(page).catch(() => {}));
        });
      });
    },
    told: async () => {
      await Promise.all(pending.splice(0));
      const count = again;
      again = 0;
      seen.clear();
      return count < ALSO_LOADS
        ? ''
        : `qa-browser: ${count} page loads were of an address already loaded, only at another window size or colour scheme. \`sizes(page, { widths, schemes, open, look })\` resizes one page where the page follows a resize, which it checks against a real load. The results above are as your script made them.`;
    },
  };
}
