import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const WORKER = readFileSync('public/sw.js', 'utf8'); // vitest runs in apps/web
const ORIGIN = 'https://hub.example.com';

type Net = () => Promise<Response>;
type Run = (...globals: unknown[]) => void;

interface Asked {
  request: { url: string; method: string; mode: string };
  preloadResponse: Promise<Response | undefined>;
  respondWith: (answer: Promise<Response>) => void;
}

// a script as the browser runs it, its globals given
const script = (code: string, ...names: string[]) =>
  runInThisContext(`(function (${names.join(',')}) {\n${code}\n})`) as Run;

// the worker over a fake scope: what it answers a navigation with, asking `net` for the hub
function navigate(path: string, net: Net, preload?: Promise<Response>, method = 'GET') {
  let handler: ((e: Asked) => void) | undefined;
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, run: (e: Asked) => void) => {
      if (type === 'fetch') handler = run;
    },
  };
  const fetched = vi.fn<Net>(net);
  script(WORKER, 'self', 'caches', 'fetch')(self, { match: () => Promise.resolve(undefined) }, fetched);
  const sent: Promise<Response>[] = [];
  handler?.({
    request: { url: ORIGIN + path, method, mode: 'navigate' },
    preloadResponse: preload ?? Promise.resolve(undefined),
    respondWith: (answer) => {
      sent.push(answer);
    },
  });
  const answer = sent[0];
  if (!answer) throw new Error('the worker answered nothing');
  return { answer: answer.then((res) => res.text()), fetched };
}

const down: Net = () => Promise.reject(new TypeError('Failed to fetch'));
const up: Net = () => Promise.resolve(new Response('the page'));
const failedPreload = () => {
  const preload = Promise.reject(new Error('preload failed'));
  preload.catch(() => undefined);
  return preload;
};

beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => vi.useRealTimers());

describe('the worker', () => {
  it('asks once for a page that works', async () => {
    const { answer, fetched } = navigate('/agents', down, up());
    await expect(answer).resolves.toBe('the page');
    expect(fetched).not.toHaveBeenCalled();
  });

  it('falls back to a plain fetch when the preload fails', async () => {
    const { answer, fetched } = navigate('/agents', up, failedPreload());
    await expect(answer).resolves.toBe('the page');
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('tries once more after a pause, then shows how each try went', async () => {
    const { answer, fetched } = navigate('/agents?token=abc', down);
    await vi.advanceTimersByTimeAsync(1000);
    const html = await answer;
    expect(fetched).toHaveBeenCalledTimes(3);
    expect(html).toContain('Failed to fetch');
    expect(html).not.toContain('token=abc');
  });

  it.each([
    ['/oauth/callback?code=abc', 'GET'],
    ['/agents', 'POST'],
  ])('never sends %s by %s a second time', async (path, method) => {
    const { answer, fetched } = navigate(path, down, undefined, method);
    await expect(answer).resolves.toContain('be reached');
    expect(fetched).toHaveBeenCalledTimes(1);
  });
});

describe('the offline page', () => {
  const kept = new Map<string, string>();
  const caches = {
    open: () =>
      Promise.resolve({
        match: (key: string) => Promise.resolve(kept.has(key) ? new Response(kept.get(key)) : undefined),
        put: async (key: string, res: Response) => {
          kept.set(key, await res.text());
        },
      }),
  };
  let visibility: DocumentVisibilityState = 'visible';
  // the listeners each page adds, taken off again after its test
  const added: [EventTarget, string, EventListener][] = [];

  beforeEach(() => {
    kept.clear();
    sessionStorage.clear();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    for (const target of [globalThis, document]) {
      const add = target.addEventListener.bind(target);
      vi.spyOn(target, 'addEventListener').mockImplementation((type: string, run: unknown) => {
        added.push([target, type, run as EventListener]);
        add(type, run as EventListener);
      });
    }
  });
  afterEach(() => {
    for (const [target, type, run] of added.splice(0)) target.removeEventListener(type, run);
    vi.restoreAllMocks();
  });

  async function open(net: Net, onLine = true) {
    const { answer } = navigate('/agents', down);
    await vi.advanceTimersByTimeAsync(1000);
    const html = new DOMParser().parseFromString(await answer, 'text/html');
    const code = html.querySelector('script')?.textContent ?? '';
    html.querySelector('script')?.remove();
    document.body.innerHTML = html.body.innerHTML;
    const asked = vi.fn<Net>(net);
    const reload = vi.fn<() => void>();
    const location = { host: 'hub.example.com', reload };
    script(code, 'location', 'fetch', 'caches', 'navigator')(location, asked, caches, { onLine });
    await vi.advanceTimersByTimeAsync(0);
    return { asked, reload };
  }
  const text = (id: string) => document.querySelector(`#${id}`)?.textContent;
  const listed = () => JSON.parse(kept.get('/kept/outages') ?? '[]') as { to?: number; restarted?: boolean | null }[];
  const hub =
    (uptime: number): Net =>
    () =>
      Promise.resolve(new Response('ok', { headers: { 'X-Hub-Build': 'b', 'X-Hub-Uptime': String(uptime) } }));
  const answers =
    (status: number): Net =>
    () =>
      Promise.resolve(new Response('no', { status }));

  it('asks after 1, 2 and 4 seconds, then every 10', async () => {
    const { asked } = await open(down);
    for (const [wait, calls] of [
      [1000, 1],
      [2000, 2],
      [4000, 3],
      [10_000, 4],
      [10_000, 5],
    ] as const) {
      await vi.advanceTimersByTimeAsync(wait);
      expect(asked).toHaveBeenCalledTimes(calls);
    }
    expect(text('line')).toBe("The hub's address gave no answer: the request failed at once.");
    expect(text('since')).toContain('8 tries');
    expect(listed()).toHaveLength(1);
  });

  it('waits while hidden and asks at once when shown or back online', async () => {
    const { asked } = await open(down);
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).not.toHaveBeenCalled();
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toHaveBeenCalledTimes(1);
    globalThis.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['restarted during the outage', 0, true],
    ['was up all along', 86_400, false],
  ])('reloads once the hub answers, noting that it %s', async (_, uptime, restarted) => {
    const { reload } = await open(hub(uptime));
    await vi.advanceTimersByTimeAsync(1000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(listed()[0]).toMatchObject({ restarted });
    expect(listed()[0]?.to).toBeDefined();
  });

  it('reloads for a sign-in in front of the hub, not for a proxy error', async () => {
    const signIn = await open(answers(401));
    await vi.advanceTimersByTimeAsync(1000);
    expect(signIn.reload).toHaveBeenCalledTimes(1);
    const proxy = await open(answers(502));
    await vi.advanceTimersByTimeAsync(3000);
    expect(proxy.reload).not.toHaveBeenCalled();
    expect(text('line')).toBe("The hub's address answered with error 502, not with the hub.");
  });

  it('reloads a page that keeps failing to open twice, never in a loop', async () => {
    const reloads: number[] = [];
    for (let load = 0; load < 4; load++) {
      const { reload } = await open(hub(86_400));
      await vi.advanceTimersByTimeAsync(1000);
      reloads.push(reload.mock.calls.length);
    }
    expect(reloads).toEqual([1, 1, 0, 0]);
    expect(text('line')).toContain('Press Try again');
  });

  it('tells an offline device so', async () => {
    await open(down, false);
    expect(text('title')).toBe('This device is offline');
  });
});
