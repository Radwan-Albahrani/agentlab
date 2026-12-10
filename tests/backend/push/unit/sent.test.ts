// What the hub already sent, kept in hub.db so a restart sends nothing twice: the cases that waited at a person's last
// look, each agent's ping marks, each chat's last ping and the newest homelab alerts.
import { beforeEach, describe, expect, test } from 'bun:test';
import { testHub, type TestHub } from '#tests/backend/support/hub/harness.ts';

const DAY_S = 86_400;

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

describe('sent service', () => {
  test("a person's seen cases are replaced at each look, by email", () => {
    t.hub.sent.setWebPushSeen('Sara@example.com', ['a', 'b']);
    t.hub.sent.setWebPushSeen('sara@example.com', ['b', 'c']);
    expect(t.hub.sent.webPushSeen('sara@example.com').toSorted()).toEqual(['b', 'c']);
    expect(t.hub.sent.webPushSeen('adam@example.com')).toEqual([]);
  });

  test('an agent has no ping mark until one is set, then it reads as it was set', () => {
    const now = Date.now() / 1000;
    expect(t.hub.sent.pingMark('lab', now)).toBeUndefined();
    const at = new Date(Date.now() - 60_000).toISOString();
    t.hub.sent.setPingMark('lab', { runs: at, requests: at });
    expect(t.hub.sent.pingMark('lab', now)).toEqual({ runs: at, requests: at });
  });

  test('a mark of an agent with nothing yet is kept, so its first run is caught', () => {
    t.hub.sent.setPingMark('new', { runs: '', requests: '' });
    expect(t.hub.sent.pingMark('new', Date.now() / 1000)).toEqual({ runs: '', requests: '' });
  });

  test('a mark more than a day old is not caught up from', () => {
    const old = new Date(Date.now() - 3 * DAY_S * 1000).toISOString();
    t.hub.sent.setPingMark('lab', { runs: old, requests: old });
    expect(t.hub.sent.pingMark('lab', Date.now() / 1000)).toBeUndefined();
  });

  test("a chat's last ping time is kept in seconds", () => {
    expect(t.hub.sent.pingedAt('t1')).toBeUndefined();
    t.hub.sent.setPingedAt('t1', 1_700_000_000.5);
    expect(t.hub.sent.pingedAt('t1')).toBe(1_700_000_000.5);
  });

  test('the alerts sent keep the newest time and their ids', () => {
    expect(t.hub.sent.alertsSent()).toEqual({ at: undefined, ids: new Set() });
    t.hub.sent.addAlerts([
      { id: 'n1', at: 1_700_000_000 },
      { id: 'n2', at: 1_700_000_100 },
    ]);
    expect(t.hub.sent.alertsSent()).toEqual({ at: 1_700_000_100, ids: new Set(['n1', 'n2']) });
  });
});
