// A queue's snapshot as a named Valkey user: a person's channels queue lets its default user only ping, so the
// backup asks for the snapshot as the channels service's user.
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SERVICE_QUEUE_USER } from '@agentlab/core/channels';
import * as backup from '#agentctl/src/features/backups/utils/backup.ts';
import * as channels from '#agentctl/src/features/stacks/utils/channels.ts';
import * as config from '#agentctl/src/utils/config.ts';
import * as queues from '#agentctl/src/features/stacks/utils/queues.ts';
import { BASE, raw, tempDir } from '#tests/agentctl/support/helpers.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const PING_ONLY = 'snapshot-test-ping-only';
const SERVICE = 'snapshot-test-service';
const password = (user: string): string => `test-password-of-${user}`;
const as = (user: string): queues.Auth => ({ user, password: password(user) });
// why a call was refused, or '' when it went through
const refusal = async (call: Promise<unknown>): Promise<string> => call.then(() => '', String);

describe("who a queue's snapshot runs as", () => {
  test("a person's channels queue: the service's user with its password; any other queue: the default user", () => {
    const [d, done] = tempDir();
    try {
      const cfg = config.resolve(
        raw(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`, { cluster__data: d }),
      );
      const who = channels.people(cfg)[0] ?? '';
      const key = channels.queueKey(cfg, who, SERVICE_QUEUE_USER);
      const name = channels.queueName(who);
      expect(() => backup.queueAuth(cfg, name)).toThrow('password');
      mkdirSync(dirname(key), { recursive: true });
      writeFileSync(key, 'the-service-password\n');
      expect(backup.queueAuth(cfg, name)).toEqual({ user: SERVICE_QUEUE_USER, password: 'the-service-password' });
      expect(backup.queueAuth(cfg, 'hub')).toBeUndefined();
      expect(backup.queueAuth(cfg, 'companion-leafy')).toBeUndefined();
    } finally {
      done();
    }
  });
});

describe.skipIf(!socket)('on a real Valkey with an ACL', () => {
  let admin: RedisClient;

  beforeAll(async () => {
    admin = new RedisClient(`redis+unix://${socket ?? ''}`);
    // the channels queue's rules (channels.queueAcl): one user that may only ping, the service's that may run anything
    const users: [string, string][] = [
      [PING_ONLY, 'resetkeys resetchannels -@all +ping'],
      [SERVICE, '~* &* +@all'],
    ];
    for (const [user, rules] of users) {
      await admin.send('ACL', ['SETUSER', user, 'reset', 'on', `>${password(user)}`, ...rules.split(' ')]);
    }
  });

  afterAll(async () => {
    for (const user of [PING_ONLY, SERVICE]) await admin.send('ACL', ['DELUSER', user]);
    admin.close();
  });

  test('a command runs as the given user: refused under one that may only ping, a wrong password refused', async () => {
    const target = socket ?? '';
    expect(await queues.command(target, ['PING'], 10, as(PING_ONLY))).toBe('PONG');
    expect(await refusal(queues.command(target, ['LASTSAVE'], 10, as(PING_ONLY)))).toMatch(/NOPERM/);
    expect(await refusal(queues.command(target, ['PING'], 10, { user: SERVICE, password: 'wrong' }))).toMatch(
      /WRONGPASS/,
    );
    expect(await queues.command(target, ['LASTSAVE'], 10, as(SERVICE))).toBeNumber();
  });

  test("the snapshot runs as the service's user", async () => {
    // LASTSAVE counts seconds: one apart from any save before it, so the new one shows
    await Bun.sleep(1100);
    expect(await refusal(queues.snapshot(socket ?? '', as(PING_ONLY), 5))).toMatch(/NOPERM/);
    expect(await refusal(queues.snapshot(socket ?? '', as(SERVICE), 30))).toBe('');
  }, 40_000);
});
