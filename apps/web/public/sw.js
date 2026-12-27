// The hub's service worker: the installed app's page and scripts, when this device keeps them (src/shared/api/kept.ts
// puts them there, checks them with the hub at every open and drops them), an offline page when the hub can't be
// reached, and its notifications. The worker itself keeps nothing, and never answers for the API.

// The offline page's own script, written into the page as text: it uses nothing from outside this function. It asks
// the hub again by itself, says what it knows, and notes the outage on this device (src/shared/api/outages.ts reads it).
function offlinePage(failed) {
  const WAITS_MS = [1000, 2000, 4000]; // then every 10 s
  const LATER_MS = 10_000;
  const TIMEOUT_MS = 10_000;
  const RESUME_MS = 300_000; // an outage seen longer ago than this is over
  const RELOADS = 2; // how often it reloads by itself before it leaves that to the person
  const el = (id) => document.getElementById(id);
  const clock = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const secs = (ms) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  // never an address out of the browser's error: it can carry a query string
  const plain = (error) => String(error).replace(/\b\w+:\/\/\S+/g, '(address)');

  try {
    const theme = localStorage.getItem('hub-theme');
    if (theme === 'light' || theme === 'dark') document.documentElement.style.colorScheme = theme;
  } catch {
    /* storage blocked */
  }

  const log = failed.map((t) => ({ at: t.at, ms: t.ms, how: `page: ${plain(t.error)}` }));
  let outage = { from: failed[0]?.at ?? Date.now(), last: Date.now(), tries: 0 };
  let timer;
  let asking = false;
  let tried = 0;
  let stopped = false;
  let last = { ...failed.at(-1), kind: 'failed' };

  async function note(change) {
    try {
      const cache = await caches.open('hub-outages');
      const found = await cache.match('/kept/outages');
      const list = found ? await found.json() : [];
      const open = list[0] && list[0].to === undefined ? list.shift() : undefined;
      if (open && outage.last - open.last < RESUME_MS && open.from < outage.from)
        outage = { ...outage, from: open.from, tries: Math.max(outage.tries, open.tries) };
      else if (open && open.from !== outage.from) list.unshift({ ...open, to: open.last, restarted: null });
      Object.assign(outage, change);
      await cache.put('/kept/outages', Response.json([outage, ...list].slice(0, 20)));
    } catch {
      Object.assign(outage, change); // no storage: the page works without its history
    }
  }

  // whether it may reload by itself, counting that it does: never a loop
  function mayReload() {
    try {
      const had = JSON.parse(sessionStorage.getItem('hub-reloads') ?? 'null');
      const count = had && Date.now() - had.at < RESUME_MS ? had.count : 0;
      if (count >= RELOADS) return false;
      sessionStorage.setItem('hub-reloads', JSON.stringify({ at: Date.now(), count: count + 1 }));
      return true;
    } catch {
      return false;
    }
  }

  function show() {
    const offline = navigator.onLine === false;
    el('title').textContent = offline ? 'This device is offline' : "The hub can't be reached";
    let line;
    if (stopped) line = "The hub's address answers, but the page still doesn't open. Press Try again.";
    else if (offline) line = 'The hub opens by itself once this device is back online.';
    else if (last.kind === 'status') line = `The hub's address answered with error ${last.status}, not with the hub.`;
    else if (last.kind === 'timeout') line = `The hub's address gave no answer: timed out after ${secs(TIMEOUT_MS)}.`;
    else
      line = `The hub's address gave no answer: the request failed ${last.ms < 2000 ? 'at once' : `after ${secs(last.ms)}`}.`;
    // only a change is written: a screen reader hears it once
    if (el('line').textContent !== line) el('line').textContent = line;
    const count = failed.length + outage.tries;
    el('since').textContent =
      `Since ${clock(outage.from)} · ${count} ${count === 1 ? 'try' : 'tries'}${stopped ? '' : ' · it keeps trying'}`;
    el('report').textContent = [
      `Time: ${new Date().toISOString()}`,
      `Address: ${location.host}`,
      `Device says it is online: ${offline ? 'no' : 'yes'}`,
      `Unreachable since: ${new Date(outage.from).toISOString()}`,
      `Tries: ${count}`,
      ...log.slice(-20).map((t) => `${new Date(t.at).toISOString()}  after ${secs(t.ms)}  ${t.how}`),
    ].join('\n');
  }

  async function ask() {
    const at = Date.now();
    const stop = new AbortController();
    const deadline = setTimeout(() => stop.abort(), TIMEOUT_MS);
    try {
      const res = await fetch('/health', { cache: 'no-store', redirect: 'manual', signal: stop.signal });
      // a redirect, a refusal or a page without the hub's mark is a sign-in (or a network's own page) in front of it
      const signIn = res.type === 'opaqueredirect' || res.status === 401 || res.status === 403;
      if (res.ok && res.headers.has('X-Hub-Build'))
        return { kind: 'hub', at, ms: Date.now() - at, uptime: res.headers.get('X-Hub-Uptime') };
      if (signIn || res.ok) return { kind: 'sign-in', at, ms: Date.now() - at };
      return { kind: 'status', at, ms: Date.now() - at, status: res.status };
    } catch (error) {
      const kind = stop.signal.aborted ? 'timeout' : 'failed';
      return { kind, at, ms: Date.now() - at, error: plain(error) };
    } finally {
      clearTimeout(deadline);
    }
  }

  function later() {
    clearTimeout(timer);
    if (stopped || document.visibilityState === 'hidden') return;
    timer = setTimeout(() => void again(), WAITS_MS[tried] ?? LATER_MS);
  }

  async function again() {
    if (asking || stopped || document.visibilityState === 'hidden') return;
    asking = true;
    clearTimeout(timer);
    const answer = await ask();
    const how = { hub: 'the hub answered', 'sign-in': 'a sign-in answered', status: `error ${answer.status}` };
    log.push({ at: answer.at, ms: answer.ms, how: `/health: ${how[answer.kind] ?? answer.error}` });
    if (answer.kind === 'hub' || answer.kind === 'sign-in') {
      const now = Date.now();
      // the hub restarted during the outage when it has run for less long than the outage lasted
      const restarted = answer.uptime ? Number(answer.uptime) * 1000 < now - outage.from : null;
      await note({ to: now, last: now, restarted });
      if (mayReload()) return location.reload();
      stopped = true;
    } else {
      last = answer;
      tried += 1;
      await note({ last: Date.now(), tries: outage.tries + 1 });
    }
    asking = false;
    show();
    later();
  }

  el('retry').addEventListener('click', () => {
    try {
      sessionStorage.removeItem('hub-reloads');
    } catch {
      /* storage blocked */
    }
    location.reload();
  });
  el('copy').addEventListener('click', async () => {
    let said = 'Copied';
    try {
      await navigator.clipboard.writeText(el('report').textContent);
    } catch {
      said = "Couldn't copy: select the text above";
    }
    el('copied').textContent = said;
  });
  addEventListener('online', () => void again());
  addEventListener('offline', show);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') clearTimeout(timer);
    else void again();
  });
  show();
  void note({}).then(() => {
    show();
    later();
  });
}

// the hub's own colours (packages/ui/src/theme.ts), inline: this page has no network
const OFFLINE_STYLE = `
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;box-sizing:border-box;
  padding:max(16px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(16px,env(safe-area-inset-bottom))
  max(16px,env(safe-area-inset-left));background:light-dark(#f2f2f7,#000);color:light-dark(#0b0b0d,#f5f5f7);
  font:17px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,system-ui,sans-serif}
@media (min-width:900px){body{font-size:14px}}
main{width:100%;max-width:440px;text-align:center}
h1{font-size:1.4em;margin:0 0 8px}
p{margin:0 0 8px}
#since,#copied{color:light-dark(#66666c,#9d9da6);font-size:.9em}
button{font:inherit;font-weight:600;min-height:44px;padding:0 20px;border:0;border-radius:12px;cursor:pointer;
  background:light-dark(#0a62cf,#0a6cd6);color:#fff}
#retry{margin:8px 0 20px}
#copy{background:light-dark(#e5e5ea,#2c2c2e);color:inherit}
details{background:light-dark(#fff,#1c1c1e);border-radius:14px;text-align:left}
summary{cursor:pointer;min-height:44px;line-height:44px;padding:0 16px;border-radius:14px}
details div{padding:0 16px 12px}
pre{margin:0 0 12px;max-height:40vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;
  font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
#copied{display:inline-block;margin-left:8px}
:focus-visible{outline:2px solid light-dark(#0a62cf,#4aa3ff);outline-offset:2px}`;

const offlineHtml = (failed) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Agents</title>
<style>${OFFLINE_STYLE}</style></head><body><main>
<h1 id="title">The hub can't be reached</h1><p id="line" role="status"></p><p id="since"></p>
<button type="button" id="retry">Try again</button>
<details><summary>Details</summary><div><pre id="report" tabindex="0" aria-label="What happened"></pre>
<button type="button" id="copy">Copy details</button><span id="copied" role="status"></span></div></details>
</main><script>(${offlinePage})(${JSON.stringify(failed).replaceAll('<', '\\u003c')})</script></body></html>`;

// a changed worker takes over at once and reloads nothing: only a new app build does (src/lib/newVersion.ts)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) =>
  e.waitUntil(Promise.all([self.clients.claim(), self.registration.navigationPreload?.enable()])),
);

// what the hub or its sign-in answers itself, never a page of the app
const NOT_A_PAGE = /^\/(?:api|cdn-cgi|oauth|health|_[^/]*|\.well-known)(?:\/|$)|\.[^/]*$/;

const keptPage = (url) =>
  NOT_A_PAGE.test(url.pathname) || url.searchParams.has('embed')
    ? undefined
    : caches.match('/kept/page', { cacheName: 'hub-page' });

const RETRY_MS = 1000; // long enough for a short network change to pass

// The hub's answer to a navigation, else the offline page. A page asked for again is asked for once more, plainly, when
// the preload failed, and again after a pause; a sign-in's callback or a form is never sent a second time.
async function navigated(e, url) {
  const failed = [];
  const attempt = async (ask) => {
    const at = Date.now();
    try {
      return await ask();
    } catch (error) {
      failed.push({ at, ms: Date.now() - at, error: String(error) });
      return undefined;
    }
  };
  const asked = () => fetch(e.request);
  let page = await attempt(async () => (await e.preloadResponse) ?? fetch(e.request));
  if (!page && e.request.method === 'GET' && !NOT_A_PAGE.test(url.pathname)) {
    page = await attempt(asked);
    if (!page) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      page = await attempt(asked);
    }
  }
  return page ?? new Response(offlineHtml(failed), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// a page is the kept one, else the hub's, else the offline page; everything else goes straight to the network. Nothing
// kept, the browser asks for the page while this worker still starts (navigation preload): it costs the page nothing
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/assets/')) {
    e.respondWith(caches.match(e.request, { cacheName: 'hub-assets' }).then((kept) => kept ?? fetch(e.request)));
    return;
  }
  if (e.request.mode !== 'navigate') return;
  e.respondWith(
    Promise.resolve(keptPage(url))
      .catch(() => undefined) // an unreadable cache: the hub is asked
      .then((kept) => kept ?? navigated(e, url)),
  );
});

// one notification per case: a newer one for the same case (tag) replaces it; never the message itself
self.addEventListener('push', (e) => {
  const m = e.data ? e.data.json() : { title: 'Something needs you', body: '', url: '/', tag: 'hub' };
  const shown = self.registration.showNotification(m.title, {
    body: m.body,
    tag: m.tag,
    renotify: true,
    silent: !!m.silent,
    icon: '/apple-touch-icon.png',
    badge: '/favicon-32.png',
    data: { url: m.url },
  });
  const badge = navigator.setAppBadge && m.badge ? navigator.setAppBadge(m.badge) : Promise.resolve();
  e.waitUntil(Promise.all([shown, badge.catch(() => {})]));
});

// a tap opens the decision: in the hub's own window when one is open
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
      return win ? win.navigate(url).then((w) => (w || win).focus()) : self.clients.openWindow(url);
    }),
  );
});
