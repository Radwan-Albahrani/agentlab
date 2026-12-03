// The web app's calls as packages/contracts/src/hub.ts has them reach the hub's routes and answer in its shapes.
import { hub, Toast } from '@agentlab/contracts/hub';
import { beforeEach, describe, expect, test } from 'bun:test';
import { createECDH } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { b64 } from '../src/notify/webpush.ts';
import { get, post, proved, testHub, type TestHub } from './harness.ts';

const ADMIN = proved('admin@example.com');

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

describe("the hub's contract", () => {
  test('each POST answers with a toast for its input', async () => {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const subscription = {
      endpoint: 'https://push.example.com/c',
      keys: { p256dh: b64(ecdh.getPublicKey()), auth: 'a' },
    };
    const calls = [
      [hub.subscribe, { subscription }],
      [hub.unsubscribe, { endpoint: subscription.endpoint }],
      [hub.snooze, { key: 'scout/t2', until: Date.now() / 1000 + 3600 }],
      [hub.displayMode, { key: 'page.secrets', value: 'present' }],
      [hub.presenting, { toggle: true }],
    ] as const;
    for (const [c, input] of calls) {
      const sent = c.input.parse(input) as unknown;
      const a = await post(t, c.path, sent, ADMIN);
      expect([c.path, a.status, Toast.safeParse(a.json).success]).toEqual([c.path, 200, true]);
    }
  });

  test('the shell reads as records', async () => {
    for (const c of [hub.nav, hub.overview, hub.chatApps]) {
      const a = await get(t, c.path, ADMIN);
      expect([c.path, a.status, c.output.safeParse(a.json).success]).toEqual([c.path, 200, true]);
    }
  });

  test("the web app's tests read the chat apps as /api/chat-apps answers them", async () => {
    // a changed registry: write the route's answer to hub/web/src/test/chat-apps.json
    const fixture = join(import.meta.dir, '..', '..', '..', 'hub', 'web', 'src', 'test', 'chat-apps.json');
    const a = await get(t, hub.chatApps.path, ADMIN);
    expect(a.json).toEqual(JSON.parse(readFileSync(fixture, 'utf8')));
  });
});
