// Phone performance harness for the hub: frame times during gestures, taps mid-animation, glass on screen, cold
// loads and the static JS a route needs. Config-driven (see README.md); writes <out>.json and <out>.md.
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gzipSync, constants as zc } from 'node:zlib';
import { join, basename } from 'node:path';

// ---------- arguments ----------
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
    return acc;
  }, []),
);
if (!args.config || !args.base || !args.out) {
  console.error(
    'usage: bun measure.mjs --base URL --config FILE.json --out PREFIX [--runs 3] [--browsers chromium,webkit]\n' +
      '       [--parts gestures,load] [--load-runs 3] [--dist DIR] [--routes /a,/b]',
  );
  process.exit(2);
}
const base = String(args.base).replace(/\/$/, '');
const config = JSON.parse(readFileSync(args.config, 'utf8'));
const runs = Number(args.runs ?? config.runs ?? 3);
const loadRuns = Number(args['load-runs'] ?? config.loadRuns ?? runs);
const browsers = String(args.browsers ?? 'chromium,webkit').split(',');
const parts = String(args.parts ?? 'gestures,load').split(',');
const onlyRoutes = args.routes ? String(args.routes).split(',') : null;
const routes = config.routes.filter((r) => !onlyRoutes || onlyRoutes.includes(r.path));

// playwright from the working directory (or PW_DIR), so the repo needs no node_modules here
const req = createRequire(join(process.env.PW_DIR ?? process.cwd(), 'x.js'));
const { chromium, webkit } = await import(req.resolve('playwright'));

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const PHONE = {
  viewport: config.viewport ?? { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  userAgent: IPHONE,
  colorScheme: config.colorScheme ?? 'light',
  serviceWorkers: 'block',
};
const CPU = 4;
const NETWORKS = {
  slow4g: { latency: 150, downloadThroughput: (1.6e6 / 8) | 0, uploadThroughput: (750e3 / 8) | 0 },
  fast4g: { latency: 40, downloadThroughput: (9e6 / 8) | 0, uploadThroughput: (1.5e6 / 8) | 0 },
};

// ---------- small helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (x, d = 1) => (x == null || Number.isNaN(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const median = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && !Number.isNaN(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const pct = (xs, p) => {
  const v = [...xs].sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)] : null;
};
const gz = (buf) => gzipSync(buf, { level: zc.Z_BEST_COMPRESSION }).length;
const log = (...a) => console.error('[perf]', ...a);

function frameStats(deltas) {
  if (!deltas.length) return { frames: 0 };
  const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
  return {
    frames: deltas.length,
    mean: round(mean),
    p95: round(pct(deltas, 95)),
    max: round(Math.max(...deltas)),
    over16: round((100 * deltas.filter((d) => d > 16.7).length) / deltas.length),
    // rAF times jitter to 16.8 on a steady 60 Hz; over 25 ms is a frame actually missed
    over25: round((100 * deltas.filter((d) => d > 25).length) / deltas.length),
  };
}

// median of every numeric field across runs; counts of booleans as "k/n"
function mergeRuns(list) {
  const out = { runs: list.length };
  const keys = new Set(list.flatMap((r) => Object.keys(r)));
  for (const k of keys) {
    const vals = list.map((r) => r[k]);
    if (vals.every((v) => typeof v === 'number' || v == null)) out[k] = round(median(vals));
    else if (vals.every((v) => typeof v === 'boolean')) out[k] = `${vals.filter(Boolean).length}/${vals.length}`;
    else out[k] = vals;
  }
  return out;
}

// ---------- in-page probe (init script) ----------
function probe() {
  const P = { recording: false, times: [], longtasks: [], events: [], lcp: null, fcp: null };
  window.__perf = P;
  try {
    new PerformanceObserver((l) =>
      P.longtasks.push(...l.getEntries().map((e) => ({ start: e.startTime, dur: e.duration }))),
    ).observe({
      type: 'longtask',
      buffered: true,
    });
  } catch {}
  try {
    new PerformanceObserver((l) =>
      P.events.push(
        ...l.getEntries().map((e) => ({
          name: e.name,
          start: e.startTime,
          duration: e.duration,
          processing: e.processingEnd - e.processingStart,
          delay: e.processingStart - e.startTime,
          interactionId: e.interactionId,
        })),
      ),
    ).observe({ type: 'event', buffered: true, durationThreshold: 16 });
  } catch {}
  try {
    new PerformanceObserver((l) => {
      const last = l.getEntries().at(-1);
      if (last) P.lcp = { time: last.startTime, size: last.size, el: last.element?.tagName ?? null };
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) if (e.name === 'first-contentful-paint') P.fcp = e.startTime;
    }).observe({ type: 'paint', buffered: true });
  } catch {}
  P.start = () => {
    P.times = [];
    P.from = performance.now();
    P.recording = true;
    const tick = (t) => {
      if (!P.recording) return;
      P.times.push(t);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  P.stop = () => {
    P.recording = false;
    const to = performance.now();
    const deltas = P.times.slice(1).map((t, i) => t - P.times[i]);
    const lt = P.longtasks.filter((e) => e.start >= P.from && e.start <= to);
    return { deltas, longtasks: lt.length, longtaskMs: lt.reduce((a, e) => a + e.dur, 0), ms: to - P.from };
  };
  // the tap test: the first pointerdown/keydown after arming starts the animation, the next pointerdown is the tap
  P.armTap = (targetSel, effect) => {
    const s = { begin: null, tap: null, hit: null, hitEl: null, effectAt: null, paintedAt: null };
    P.tapState = s;
    const ok = () => {
      const t = document.querySelector(targetSel);
      for (const e of effect) {
        if (e.url && location.pathname === e.url) return true;
        if (e.selected && t && (t.getAttribute('aria-selected') === 'true' || t.hasAttribute('data-selected'))) return true;
        if (e.visible) {
          const v = document.querySelector(e.visible);
          if (v && v.getClientRects().length && getComputedStyle(v).visibility !== 'hidden') return true;
        }
        if (e.gone && !document.querySelector(e.gone)) return true;
      }
      return false;
    };
    const onDown = (ev) => {
      if (s.begin == null) {
        s.begin = ev.timeStamp;
        return;
      }
      if (s.tap != null) return;
      s.tap = ev.timeStamp;
      const t = document.querySelector(targetSel);
      s.hit = !!t && t.contains(ev.target);
      const h = ev.target;
      s.hitEl = h
        ? h.tagName.toLowerCase() +
          (h.getAttribute('aria-label') ? `[aria-label="${h.getAttribute('aria-label')}"]` : '') +
          (h.getAttribute('role') ? `[role=${h.getAttribute('role')}]` : '')
        : null;
      const watch = (ft) => {
        if (s.effectAt == null) {
          if (ok()) s.effectAt = ft;
          else if (performance.now() - s.tap > 3000) return;
          requestAnimationFrame(watch);
        } else if (s.paintedAt == null) s.paintedAt = ft;
      };
      requestAnimationFrame(watch);
    };
    addEventListener('pointerdown', onDown, { capture: true });
    addEventListener('keydown', onDown, { capture: true });
    s.off = () => {
      removeEventListener('pointerdown', onDown, { capture: true });
      removeEventListener('keydown', onDown, { capture: true });
    };
  };
}

// ---------- glass census ----------
function census(edgeSel) {
  const vis = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth)
      return false;
    let op = 1;
    for (let x = e; x; x = x.parentElement) {
      const s = getComputedStyle(x);
      if (s.display === 'none' || (x === e && s.visibility === 'hidden')) return false;
      op *= Number(s.opacity);
    }
    return op > 0.01;
  };
  const bf = (e) => {
    const s = getComputedStyle(e);
    const v = s.backdropFilter || s.webkitBackdropFilter;
    return !!v && v !== 'none' ? v : null;
  };
  const isEdge = (e) => {
    if (edgeSel) return !!e.closest(edgeSel);
    const p = e.parentElement;
    if (!p || p.getAttribute('aria-hidden') !== 'true' || getComputedStyle(p).position !== 'fixed') return false;
    return [...p.children].filter(bf).length >= 2;
  };
  const all = [...document.querySelectorAll('*')].filter(bf);
  const edge = all.filter(isEdge);
  const rest = all.filter((e) => !isEdge(e));
  const canvases = [...document.querySelectorAll('canvas')].filter((c) => c.closest('.lg-glass, [data-drawn], .lg-drawn'));
  const describe = (e) =>
    (e.className && typeof e.className === 'string' ? e.className.split(' ').find((c) => c.startsWith('lg-')) : null) ??
    e.tagName.toLowerCase();
  return {
    backdrop: rest.filter(vis).length,
    backdropMounted: rest.length,
    backdropKinds: rest.filter(vis).map(describe),
    edgeBands: edge.filter(vis).length,
    edgeBandsMounted: edge.length,
    webglCanvases: canvases.filter(vis).length,
    webglCanvasesMounted: canvases.length,
  };
}

// ---------- page actions ----------
async function ready(page) {
  const r = config.ready ?? {};
  if (r.waitFor) await page.locator(r.waitFor).first().waitFor({ state: 'visible', timeout: 30_000 });
  if (r.waitGone)
    await page
      .locator(r.waitGone)
      .first()
      .waitFor({ state: 'detached', timeout: 30_000 })
      .catch(() => {});
}

async function center(page, sel) {
  // the one on screen: a layout can keep a hidden twin (the desktop bar's button) in the page
  const box = await page.locator(sel).filter({ visible: true }).first().boundingBox();
  if (!box) throw new Error(`no box for ${sel}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function tapSel(page, sel) {
  const { x, y } = await center(page, sel);
  await page.touchscreen.tap(x, y);
}

async function closeSheet(page, g) {
  if (g.close?.key) await page.keyboard.press(g.close.key);
  else await tapSel(page, g.close?.selector ?? g.close);
}

async function openSheet(page, g) {
  await tapSel(page, g.trigger);
  await page.locator(g.sheet).first().waitFor({ state: 'visible', timeout: 10_000 });
}

const record = {
  start: (page) => page.evaluate(() => window.__perf.start()),
  stop: async (page, engine) => {
    const r = await page.evaluate(() => window.__perf.stop());
    const s = frameStats(r.deltas);
    if (engine === 'chromium') Object.assign(s, { longtasks: r.longtasks, longtaskMs: round(r.longtaskMs) });
    else s.gaps50 = r.deltas.filter((d) => d > 50).length;
    return s;
  },
};

async function gestureSheet(page, g, engine) {
  await record.start(page);
  await openSheet(page, g);
  await sleep(g.openMs ?? 900);
  await closeSheet(page, g);
  await page
    .locator(g.sheet)
    .first()
    .waitFor({ state: 'hidden', timeout: 10_000 })
    .catch(() => {});
  await sleep(g.closeMs ?? 900);
  return record.stop(page, engine);
}

async function gestureTabs(page, g, engine) {
  const n = await page.locator(g.tabs).count();
  const order = g.order ?? [...Array(n).keys()].slice(1).concat(0);
  await record.start(page);
  for (const i of order) {
    const { x, y } = await center(page, `${g.tabs} >> nth=${i}`);
    await page.touchscreen.tap(x, y);
    await sleep(g.dwellMs ?? 1000);
  }
  return record.stop(page, engine);
}

async function gestureScroll(page, g, engine, cdp) {
  const sel = g.scroller ?? 'window';
  const room = await page.evaluate((sel) => {
    const el = sel === 'window' ? document.scrollingElement : document.querySelector(sel);
    el.scrollTop = 0;
    return el.scrollHeight - el.clientHeight;
  }, sel);
  const distance = Math.min(g.distance ?? 1500, room);
  if (distance < 100) return { skipped: `only ${room}px to scroll` };
  await sleep(400);
  const at =
    sel === 'window'
      ? { x: PHONE.viewport.width / 2, y: PHONE.viewport.height * 0.6 }
      : await page.evaluate((sel) => {
          const r = document.querySelector(sel).getBoundingClientRect();
          const top = Math.max(0, r.top),
            bottom = Math.min(innerHeight, r.bottom);
          return { x: r.left + r.width / 2, y: top + (bottom - top) * 0.6 };
        }, sel);
  await record.start(page);
  if (engine === 'chromium') {
    // a finger: touch-sourced gesture down the list, then back up
    for (const dir of [-1, 1])
      await cdp.send('Input.synthesizeScrollGesture', {
        x: Math.round(at.x),
        y: Math.round(at.y),
        yDistance: dir * distance,
        speed: g.speed ?? 1200,
        gestureSourceType: 'touch',
        preventFling: false,
      });
    await sleep(500);
  } else {
    // WebKit has no synthetic touch scroll and Playwright refuses mouse.wheel in mobile WebKit: script scrolls 40 px a frame
    await page.evaluate(
      ({ sel, distance }) =>
        new Promise((done) => {
          const el = sel === 'window' ? document.scrollingElement : document.querySelector(sel);
          let moved = 0;
          let dir = 1;
          const until = performance.now() + 10_000; // headless WebKit can draw glass at ~2 fps; cap the run
          const step = () => {
            el.scrollTop += dir * 40;
            moved += 40;
            if (performance.now() > until) return done();
            if (moved >= distance) {
              if (dir < 0) return done();
              dir = -1;
              moved = 0;
            }
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
      { sel, distance },
    );
    await sleep(500);
  }
  return record.stop(page, engine);
}

async function gestureTap(page, g, engine) {
  // where the target sits before the sheet covers it: tap there even if it is moving or hidden mid-animation
  const where = await center(page, g.target);
  const startPath = await page.evaluate(() => location.pathname);
  if (g.during !== 'open') {
    await openSheet(page, g);
    await sleep(g.openMs ?? 900);
  }
  await page.evaluate(({ t, e }) => window.__perf.armTap(t, e), { t: g.target, e: g.effect });
  const t0 = Date.now();
  if (g.during === 'open') await tapSel(page, g.trigger);
  else await closeSheet(page, g);
  const wait = (g.delayMs ?? 80) - (Date.now() - t0);
  if (wait > 0) await sleep(wait);
  await page.touchscreen.tap(where.x, where.y);
  await sleep(3200);
  const s = await page.evaluate(() => {
    const s = window.__perf.tapState;
    s.off();
    const ev = window.__perf.events.filter((e) => s.tap != null && e.start >= s.tap - 2 && e.start <= s.tap + 1000);
    return { ...s, ev };
  });
  const out = {
    tapAfterStartMs: s.begin != null && s.tap != null ? round(s.tap - s.begin) : null,
    hitTarget: !!s.hit,
    hitEl: s.hitEl,
    swallowed: s.effectAt == null,
    effectFrameMs: s.effectAt != null ? round(s.effectAt - s.tap) : null,
    paintedMs: s.paintedAt != null ? round(s.paintedAt - s.tap) : null,
  };
  if (engine === 'chromium') {
    const pe = s.ev.filter((e) => /pointer|touch|click/.test(e.name));
    out.eventTimingMaxDuration = pe.length ? Math.max(...pe.map((e) => e.duration)) : null; // null: all under 16 ms
    out.eventTimingMaxProcessing = pe.length ? round(Math.max(...pe.map((e) => e.processing))) : null;
    out.eventTimingMaxDelay = pe.length ? round(Math.max(...pe.map((e) => e.delay))) : null;
    out.eventTimingEntries = pe.map((e) => `${e.name}:${round(e.duration, 0)}`).join(' ');
  }
  // back where it began for the next run
  if ((await page.evaluate(() => location.pathname)) !== startPath) await gotoRoute(page, startPath);
  else if (
    await page
      .locator(g.sheet)
      .first()
      .isVisible()
      .catch(() => false)
  )
    await closeSheet(page, g).catch(() => {});
  return out;
}

async function gotoRoute(page, path) {
  await page.goto(base + path, { waitUntil: 'load', timeout: 60_000 });
  await ready(page);
  await sleep(config.settleMs ?? 2500);
}

// ---------- gestures pass ----------
async function gestures(engine) {
  const type = engine === 'chromium' ? chromium : webkit;
  const browser = await type.launch(engine === 'chromium' ? { channel: 'chromium' } : {});
  const context = await browser.newContext(PHONE);
  await context.addInitScript(probe);
  const page = await context.newPage();
  const cdp = engine === 'chromium' ? await context.newCDPSession(page) : null;
  const out = {};
  for (const route of routes) {
    const r = (out[route.path] = { gestures: {} });
    log(engine, route.path);
    await gotoRoute(page, route.path);
    if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
    r.glass = await page.evaluate(census, config.scrollEdge ?? null);
    for (const g of route.gestures ?? []) {
      const list = [];
      for (let i = 0; i < runs; i++) {
        try {
          if (g.type === 'tabs' || g.type === 'tap' || i > 0) {
            if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
            await gotoRoute(page, route.path);
            if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
          }
          const fn = { sheet: gestureSheet, tabs: gestureTabs, scroll: gestureScroll, tap: gestureTap }[g.type];
          list.push(await fn(page, g, engine, cdp));
          if (g.type === 'scroll' && i === 0 && !list[0].skipped) {
            // glass with the page scrolled a little: the top scroll edge shows
            await page.evaluate((sel) => {
              const el = !sel || sel === 'window' ? document.scrollingElement : document.querySelector(sel);
              el.scrollTop = 300;
            }, g.scroller);
            await sleep(600);
            r.glassScrolled = await page.evaluate(census, config.scrollEdge ?? null);
          }
        } catch (e) {
          list.push({ error: String(e.message ?? e).split('\n')[0] });
        }
      }
      if (g.type === 'sheet') {
        // glass with the sheet open, counted outside the recorded runs
        try {
          await openSheet(page, g);
          await sleep(g.openMs ?? 900);
          (r.glassSheetOpen ??= {})[g.name] = await page.evaluate(census, config.scrollEdge ?? null);
          await closeSheet(page, g);
          await sleep(g.closeMs ?? 900);
        } catch (e) {
          (r.glassSheetOpen ??= {})[g.name] = { error: String(e.message ?? e).split('\n')[0] };
        }
      }
      const ok = list.filter((x) => !x.error && !x.skipped);
      r.gestures[g.name] = ok.length
        ? { type: g.type, ...mergeRuns(ok.map(({ hitEl, eventTimingEntries, ...rest }) => rest)), detail: list }
        : { type: g.type, error: list[0]?.error ?? list[0]?.skipped, detail: list };
    }
    if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  }
  await browser.close();
  return out;
}

// ---------- cold loads (Chromium) ----------
async function loads() {
  const browser = await chromium.launch({ channel: 'chromium' });
  const out = {};
  for (const route of routes.filter((r) => r.load !== false)) {
    out[route.path] = {};
    for (const [net, cond] of Object.entries(NETWORKS)) {
      const list = [];
      for (let i = 0; i < loadRuns; i++) {
        log('load', route.path, net, i + 1);
        const context = await browser.newContext(PHONE);
        await context.addInitScript(probe);
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        await cdp.send('Network.enable');
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
        await cdp.send('Network.emulateNetworkConditions', { offline: false, ...cond });
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
        const scripts = new Map();
        cdp.on('Network.responseReceived', (e) => {
          if (e.type === 'Script')
            scripts.set(e.requestId, {
              url: e.response.url,
              encoding: e.response.headers['content-encoding'] ?? e.response.headers['Content-Encoding'] ?? null,
            });
        });
        cdp.on('Network.loadingFinished', (e) => {
          const s = scripts.get(e.requestId);
          if (s) s.encoded = e.encodedDataLength;
        });
        const bodies = [];
        page.on('response', (res) => {
          if (res.request().resourceType() === 'script')
            bodies.push(
              res
                .body()
                .then((b) => ({ url: res.url(), raw: b.length, gzip: gz(b) }))
                .catch(() => null),
            );
        });
        const t0 = Date.now();
        try {
          await page.goto(base + route.path, { waitUntil: 'load', timeout: 90_000 });
          const loadMs = Date.now() - t0;
          await ready(page);
          const readyMs = Date.now() - t0;
          await sleep(1500);
          const p = await page.evaluate(() => ({ lcp: window.__perf.lcp, fcp: window.__perf.fcp }));
          const b = (await Promise.all(bodies)).filter(Boolean);
          const files = [...scripts.values()];
          list.push({
            lcp: p.lcp?.time ?? null,
            lcpEl: p.lcp?.el ?? null,
            fcp: p.fcp,
            loadEventMs: loadMs,
            readyMs,
            jsFiles: files.length,
            jsEncodedKB: files.reduce((a, f) => a + (f.encoded ?? 0), 0) / 1024,
            jsRawKB: b.reduce((a, f) => a + f.raw, 0) / 1024,
            jsGzipKB: b.reduce((a, f) => a + f.gzip, 0) / 1024,
            contentEncoding: [...new Set(files.map((f) => f.encoding))].join(','),
            scripts: files.map((f) => new URL(f.url).pathname),
          });
        } catch (e) {
          list.push({ error: String(e.message ?? e).split('\n')[0] });
        }
        await context.close();
      }
      const ok = list.filter((x) => !x.error);
      out[route.path][net] = ok.length
        ? {
            ...mergeRuns(ok.map(({ lcpEl, contentEncoding, scripts, ...rest }) => rest)),
            lcpEl: ok[0].lcpEl,
            contentEncoding: ok[0].contentEncoding,
            scripts: ok[0].scripts,
          }
        : { error: list[0]?.error };
    }
  }
  await browser.close();
  return out;
}

// ---------- static bundle ----------
function bundle(dist, loadOut) {
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const refs = [
    ...[...html.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/g)].map((m) => m[1]),
    ...[...html.matchAll(/<link[^>]*rel="modulepreload"[^>]*href="([^"]+)"/g)].map((m) => m[1]),
  ].map((p) => p.replace(/^\//, ''));
  const size = (rel) => {
    const f = join(dist, rel);
    if (!existsSync(f)) return null;
    const buf = readFileSync(f);
    return { raw: buf.length, gzip: gz(buf) };
  };
  // static imports only ("import"./x.js" and from"./x.js"); import("…") is lazy and left out
  const seen = new Set();
  const walk = (rel) => {
    if (seen.has(rel) || !existsSync(join(dist, rel))) return;
    seen.add(rel);
    const src = readFileSync(join(dist, rel), 'utf8');
    for (const m of src.matchAll(/(?:\bimport|\bfrom)\s*["'](\.{1,2}\/[^"']+\.js)["']/g)) {
      walk(join(rel, '..', m[1]).replace(/^\.\//, ''));
    }
  };
  refs.forEach(walk);
  const sum = (set) =>
    [...set].reduce(
      (a, r) => {
        const s = size(r);
        return { raw: a.raw + (s?.raw ?? 0), gzip: a.gzip + (s?.gzip ?? 0) };
      },
      { raw: 0, gzip: 0 },
    );
  const entry = sum(seen);
  const allJs = readdirSync(join(dist, 'assets')).filter((f) => f.endsWith('.js'));
  const out = {
    dist,
    entryFiles: seen.size,
    entryRawKB: round(entry.raw / 1024),
    entryGzipKB: round(entry.gzip / 1024),
    totalJsFiles: allJs.length,
    routes: {},
  };
  // a route's first render: the entry's closure plus the lazy chunks the route actually fetched (from the fast 4G load)
  for (const [path, nets] of Object.entries(loadOut ?? {})) {
    const fetched = (nets.fast4g?.scripts ?? []).map((p) => p.replace(/^\//, '')).filter((p) => existsSync(join(dist, p)));
    const set = new Set([...seen, ...fetched]);
    const s = sum(set);
    out.routes[path] = {
      files: set.size,
      lazyFiles: [...set].filter((f) => !seen.has(f)).map((f) => basename(f)),
      rawKB: round(s.raw / 1024),
      gzipKB: round(s.gzip / 1024),
    };
  }
  return out;
}

// ---------- report ----------
function markdown(res) {
  const L = [];
  const f = (x) => (x == null ? '–' : String(x));
  L.push(`# Hub perf: ${res.config} (${res.base})`, '', `${res.date}. Phone 390x844 @3x, touch, iPhone UA. ${res.note}`, '');
  for (const [engine, routesOut] of Object.entries(res.gestures ?? {})) {
    L.push(
      `## Gestures, ${engine}${engine === 'chromium' ? ' (CPU 4x throttled)' : ' (unthrottled: WebKit cannot throttle CPU)'}`,
      '',
    );
    L.push(
      `| route | gesture | frames | mean ms | p95 ms | max ms | % >16.7 | % >25 | ${engine === 'chromium' ? 'long tasks (ms)' : 'rAF gaps >50 ms'} | tap: effect frame ms | tap: swallowed | tap ms after start |`,
      '|---|---|---|---|---|---|---|---|---|---|---|---|',
    );
    for (const [path, r] of Object.entries(routesOut)) {
      for (const [name, g] of Object.entries(r.gestures)) {
        if (g.error) {
          L.push(`| ${path} | ${name} | error: ${g.error} ||||||||||`);
          continue;
        }
        const lt = engine === 'chromium' ? `${f(g.longtasks)} (${f(g.longtaskMs)})` : f(g.gaps50);
        if (g.type === 'tap')
          L.push(
            `| ${path} | ${name} | | | | | | | ${engine === 'chromium' ? `event timing max ${f(g.eventTimingMaxDuration)} ms` : 'n/a'} | ${f(g.effectFrameMs)} | ${f(g.swallowed)} | ${f(g.tapAfterStartMs)} |`,
          );
        else
          L.push(
            `| ${path} | ${name} | ${f(g.frames)} | ${f(g.mean)} | ${f(g.p95)} | ${f(g.max)} | ${f(g.over16)} | ${f(g.over25)} | ${lt} | | | |`,
          );
      }
    }
    L.push(
      '',
      `### Glass on screen, ${engine}`,
      '',
      '| route | backdrop-filter (visible / mounted) | scroll-edge bands visible at top / scrolled (mounted) | Glisse WebGL canvases (visible / mounted) |',
      '|---|---|---|---|',
    );
    for (const [path, r] of Object.entries(routesOut)) {
      const g = r.glass,
        s = r.glassScrolled;
      L.push(
        `| ${path} | ${g.backdrop} / ${g.backdropMounted} | ${g.edgeBands} / ${s ? s.edgeBands : '–'} (${g.edgeBandsMounted}) | ${g.webglCanvases} / ${g.webglCanvasesMounted} |`,
      );
      for (const [name, o] of Object.entries(r.glassSheetOpen ?? {}))
        if (!o.error)
          L.push(
            `| ${path}, ${name} (open) | ${o.backdrop} / ${o.backdropMounted} | ${o.edgeBands} (${o.edgeBandsMounted}) | ${o.webglCanvases} / ${o.webglCanvasesMounted} |`,
          );
    }
    L.push('');
  }
  if (res.loads) {
    L.push(
      '## Cold loads, Chromium CPU 4x (median of runs)',
      '',
      '| route | LCP slow 4G | FCP slow 4G | LCP fast 4G | FCP fast 4G | JS files | JS transferred KB | JS gzip-9 KB | static first-render JS gzip KB |',
      '|---|---|---|---|---|---|---|---|---|',
    );
    for (const [path, n] of Object.entries(res.loads)) {
      const s = n.slow4g ?? {},
        q = n.fast4g ?? {};
      L.push(
        `| ${path} | ${f(round(s.lcp, 0))} | ${f(round(s.fcp, 0))} | ${f(round(q.lcp, 0))} | ${f(round(q.fcp, 0))} | ${f(q.jsFiles)} | ${f(q.jsEncodedKB)} | ${f(q.jsGzipKB)} | ${f(res.bundle?.routes?.[path]?.gzipKB)} |`,
      );
    }
    L.push('');
  }
  if (res.bundle)
    L.push(
      `Static entry closure (index.html script + modulepreloads + static imports): ${res.bundle.entryFiles} files, ${res.bundle.entryGzipKB} KB gzip, ${res.bundle.entryRawKB} KB raw.`,
      '',
    );
  return L.join('\n');
}

// ---------- main ----------
const res = {
  config: args.config,
  base,
  date: new Date().toISOString(),
  runs,
  note: 'Medians of runs. Chromium: full Chromium in new headless mode, software rendering (no GPU in WSL). WebKit: Playwright WPE build, no CPU throttling, no Event Timing or Long Tasks API (rAF gaps > 50 ms stand in). Networks: slow 4G 150 ms RTT 1.6/0.75 Mbps, fast 4G 40 ms RTT 9/1.5 Mbps (CDP emulation).',
};
const t0 = Date.now();
if (parts.includes('gestures')) {
  res.gestures = {};
  for (const engine of browsers) res.gestures[engine] = await gestures(engine); // one browser at a time
}
if (parts.includes('load')) res.loads = await loads();
if (args.dist) res.bundle = bundle(String(args.dist), res.loads);
res.seconds = Math.round((Date.now() - t0) / 1000);
writeFileSync(`${args.out}.json`, JSON.stringify(res, null, 2));
writeFileSync(`${args.out}.md`, markdown(res));
log(`done in ${res.seconds}s: ${args.out}.json, ${args.out}.md`);
