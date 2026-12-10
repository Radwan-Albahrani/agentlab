// What the hub tells every open tab: the screens that changed, Docket's changes fanned out to /api/events, and whose a
// notice is.
import type { AddressInfo } from 'node:net';
import { beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { changes, screensOf } from '#backend/src/features/overview/index.ts';
import { buildServer } from '#backend/src/entry/hub/server.ts';
import { proved, testHub, viewAs, type TestHub } from '#tests/backend/support/hub/harness.ts';

const ADMIN = proved('admin@example.com');
const SARA = proved('sara@example.com');

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

const local = (): ReturnType<typeof viewAs> => viewAs(t);

describe('live updates', () => {
  test('live updates name only the screens that changed', async () => {
    const before = await changes(local());
    expect(Object.keys(before)).toContain('companion:scout');
    expect(await changes(local())).toEqual(before); // nothing moved: nothing to refetch
    Effect.runSync(t.hub.inbox.snooze('local', 'x', Date.now() + 60_000)); // Home changes, nothing else
    const after = await changes(local());
    expect(Object.keys(after).filter((k) => before[k] !== after[k])).toEqual(['overview']);
    // the stream: a retry hint, then a notice or a quiet line every few seconds, ending so the sign-in is re-checked
    const app = buildServer(t.hub, { eventsEvery: 50, eventsFor: 200 });
    const r = await app.inject({ method: 'GET', url: '/api/events', headers: { host: 'hub.example.com', ...ADMIN } });
    expect(r.headers['content-type']).toBe('text/event-stream');
    const first = `data: ${JSON.stringify({ changed: [], build: t.hub.build })}\n\n`;
    expect(r.body).toStartWith(`retry: 3000\n\n${first}: quiet\n\n`);
  });

  test("Docket's changes reach each tab as they come, a person's inbox only theirs", async () => {
    const app = buildServer(t.hub, { eventsEvery: 10_000, eventsFor: 300 });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/events`;
      // the headers arrive with the stream's first line, written just as the tab subscribes: no telling before that
      const tab = (who: Record<string, string>) => fetch(url, { headers: { host: 'hub.example.com', ...who } });
      const [saraTab, adminTab] = await Promise.all([tab(SARA), tab(ADMIN)]);
      t.hub.changes.tell({ upstream: 'docket', topic: 'issue', id: 'i1' });
      t.hub.changes.tell({ upstream: 'docket', topic: 'issue', id: 'i2' });
      t.hub.changes.tell({ upstream: 'docket', topic: 'inbox', id: 'Sara@example.com' });
      await Bun.sleep(50);
      t.hub.changes.tell({ upstream: 'docket', topic: '', id: '' }); // a reset: anything of Docket
      const [sara, admin] = (await Promise.all([saraTab.text(), adminTab.text()])).map((body) =>
        body
          .split('\n\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => (JSON.parse(l.slice(6)) as { changed: string[] }).changed)
          .filter((c) => c.length),
      );
      expect(sara).toEqual([['docket:issue', 'docket:inbox'], ['docket']]);
      expect(admin).toEqual([['docket:issue'], ['docket']]);
    } finally {
      await app.close();
    }
  });

  test('what a feed tells names screens, and an inbox is its person’s alone', () => {
    expect(screensOf({ upstream: 'docket', topic: 'run', id: 'r1' }, 'sara@example.com')).toEqual(['docket:run']);
    expect(screensOf({ upstream: 'docket', topic: 'inbox', id: 'omar@example.com' }, 'sara@example.com')).toEqual([]);
    expect(screensOf({ upstream: 'docket', topic: '', id: '' }, 'sara@example.com')).toEqual(['docket']);
  });
});
