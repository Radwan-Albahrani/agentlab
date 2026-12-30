// image/qa-sizes.ts: one page at several sizes over a stand-in, and the count of loads it could have saved.
import { describe, expect, test } from 'bun:test';
import { loadTracker, sizes, type At } from '#image/qa-sizes.ts';

// A page whose layout follows its window, or the window it was loaded at when `reads` is 'at load'.
function fake(reads: 'live' | 'at load' = 'live', themed = true) {
  const done: string[] = [];
  let window = { width: 1280, height: 900 };
  let scheme = 'light';
  let loaded = window;
  const page = {
    viewportSize: () => window,
    setViewportSize: (size: typeof window) => Promise.resolve(void (window = size)),
    emulateMedia: ({ colorScheme }: { colorScheme: string }) => Promise.resolve(void (scheme = colorScheme)),
    evaluate: () =>
      Promise.resolve(`${reads === 'live' ? window.width : loaded.width} ${themed ? scheme : ''} in ${window.width}`),
  };
  const open = () => {
    loaded = window;
    done.push(`load ${window.width} ${scheme}`);
    return Promise.resolve();
  };
  const look = ({ width }: At) => ({ cards: (reads === 'live' ? width : loaded.width) >= 600 ? 3 : 1 });
  const said: string[] = [];
  const shots: string[] = [];
  const options = {
    open,
    look,
    say: (line: string) => said.push(line),
    shot: (label: string) => Promise.resolve(void shots.push(label)),
  };
  return { page: page as never, options, done, said, shots };
}

describe('sizes', () => {
  test('loads at the widest and once at the narrowest, resizing for the rest', async () => {
    const { page, options, done, said, shots } = fake();
    const rows = await sizes(page, { ...options, widths: [320, 900, 600], schemes: ['light', 'dark'] });
    expect(done).toEqual(['load 900 light', 'load 320 dark']);
    expect(shots).toEqual([
      '900x900 light',
      '320x900 dark',
      '900x900 dark',
      '600x900 light',
      '600x900 dark',
      '320x900 light',
    ]);
    expect(rows.map((r) => `${r.width} ${r.scheme} ${r.result?.cards}`)).toEqual([
      '900 light 3',
      '900 dark 3',
      '600 light 3',
      '600 dark 3',
      '320 light 1',
      '320 dark 1',
    ]);
    expect(said).toEqual([]);
  });

  test('loads every size anew when the page reads its size at load, and says so', async () => {
    const { page, options, done, said } = fake('at load');
    const rows = await sizes(page, { ...options, widths: [900, 700, [320, 640]] });
    expect(rows.map((r) => [r.width, r.height, r.result?.cards])).toEqual([
      [900, 900, 3],
      [700, 900, 3],
      [320, 640, 1],
    ]);
    expect(done).toEqual(['load 900 light', 'load 320 light', 'load 700 light']);
    expect(said.join('\n')).toContain('every size is loaded anew');
  });

  test('says when light and dark are the same page', async () => {
    const { page, options, said } = fake('live', false);
    await sizes(page, { ...options, widths: [390], schemes: ['light', 'dark'] });
    expect(said.join('\n')).toContain('look the same');
  });
});

describe('the loads tracker', () => {
  // a context whose pages load the address and window the test sets
  function browsing() {
    let now = ['', ''];
    let loading = () => {};
    const page = {
      evaluate: () => Promise.resolve(now),
      on: (_name: string, run: () => void) => {
        loading = run;
      },
    };
    const loads = loadTracker();
    loads.follow({
      on: (_name: string, run: (p: typeof page) => void) => {
        run(page);
      },
    } as never);
    const load = (address: string, window: string) => {
      now = [address, window];
      loading();
      return new Promise((done) => setTimeout(done, 0));
    };
    return { loads, load };
  }

  test('speaks up after three loads that differ from earlier ones only in the window', async () => {
    const { loads, load } = browsing();
    for (const window of ['320x900', '390x900', '600x900', '900x900']) await load('/list en', window);
    expect(await loads.told()).toContain('3 page loads were of an address already loaded');
    expect(await loads.told()).toBe('');
  });

  test('other addresses and loads at the same window are not counted', async () => {
    const { loads, load } = browsing();
    for (const n of [1, 2, 3, 4]) await load(`/list/${n} en`, `${n}00x900`);
    for (let n = 0; n < 4; n++) await load('/list en', '320x900');
    expect(await loads.told()).toBe('');
  });
});
