// image/qa-clock.ts: the fast clock of the pages QA opens, over a page whose real clock the test moves.
import { expect, test } from 'bun:test';
import { speedUp } from '#image/qa-clock.ts';

function page() {
  const p = {
    t: 1000,
    started: [] as [string, number][],
    performance: { now: () => p.t },
    requestAnimationFrame: (run: (t: number) => void) => {
      run(p.t);
    },
    setTimeout: (_run: unknown, ms: number) => p.started.push(['timeout', ms]),
    setInterval: (_run: unknown, ms: number) => p.started.push(['interval', ms]),
    Event: class {
      get timeStamp() {
        return p.t;
      }
    },
  };
  return p;
}
const start = (p: ReturnType<typeof page>, rate: number) => {
  speedUp(rate, p as never);
};

test('the clock, the frames and the events of a page run faster together', () => {
  const p = page();
  start(p, 5);
  p.t += 100;
  let frame = 0;
  p.requestAnimationFrame((t) => (frame = t));
  expect([p.performance.now(), frame, new p.Event().timeStamp]).toEqual([1500, 1500, 1500]);
});

test('short timers get shorter; a time limit and a poll stay as they are', () => {
  const p = page();
  start(p, 5);
  p.setTimeout(null, 300);
  p.setTimeout(null, 5000);
  p.setInterval(null, 100);
  p.setInterval(null, 2000);
  expect(p.started).toEqual([
    ['timeout', 60],
    ['timeout', 5000],
    ['interval', 20],
    ['interval', 2000],
  ]);
});

test('another pace goes on from the time it is, never back', () => {
  const p = page();
  start(p, 5);
  p.t += 100;
  start(p, 1);
  expect(p.performance.now()).toBe(1500);
  p.t += 100;
  expect(p.performance.now()).toBe(1600);
  p.setTimeout(null, 300);
  expect(p.started).toEqual([['timeout', 300]]);
});
