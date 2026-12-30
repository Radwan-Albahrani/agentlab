// Slack's background reads ask once and never stand in the way of sends; a socket that stays closed is a drop.
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { App } from '@slack/bolt';
import { logger } from '@agentlab/platform/log';
import type { ChannelContext } from '#packages/platform/src/chat/contract.ts';
import { settled } from '#packages/platform/src/chat/later.ts';
import { FakeSlack, slackError } from '#packages/platform/src/chat/slack/fake.ts';
import { SlackTransport } from '#packages/platform/src/chat/slack/transport.ts';

const UNKNOWN = ['U_ONE', 'U_TWO', 'U_THREE', 'U_FOUR', 'U_FIVE'];

afterEach(async () => {
  setSystemTime();
  await settled();
});

const ctx = { app: 'slack', id: 'leafy', log: logger('slack-reads', () => {}) } as unknown as ChannelContext;

function transport(app: object = {}): { slack: SlackTransport; bot: FakeSlack; asked: string[] } {
  const bot = new FakeSlack();
  const asked: string[] = [];
  const slack = new SlackTransport(ctx, { client: bot.asClient(), user: null, app: app as App });
  return { slack, bot, asked };
}

describe('names read in the background', () => {
  test('200 lookups of 5 users Slack does not know make 5 calls', async () => {
    const { slack, bot, asked } = transport();
    bot.users.info = ({ user }: { user: string }) => {
      asked.push(user);
      return Promise.reject(slackError('user_not_found'));
    };
    const look = (): void => {
      for (let i = 0; i < 100; i++) slack.member(UNKNOWN[i % UNKNOWN.length] ?? '');
    };
    look();
    await Bun.sleep(1);
    look();
    expect(asked.toSorted()).toEqual(UNKNOWN.toSorted());
  });

  test('a send goes through while lookups are rate limited, and they are asked again a minute later', async () => {
    const { slack, bot, asked } = transport();
    bot.users.info = ({ user }: { user: string }) => {
      asked.push(user);
      return Promise.reject(new Error('A rate limit was exceeded, retry-after: 4'));
    };
    for (const uid of UNKNOWN) slack.member(uid);
    expect(await slack.post('D_OWNER', null, 'still here')).not.toBeNull();
    await Bun.sleep(1);
    for (const uid of UNKNOWN) slack.member(uid);
    expect(asked).toHaveLength(UNKNOWN.length);
    setSystemTime(new Date(Date.now() + 61_000));
    slack.member('U_ONE');
    expect(asked).toHaveLength(UNKNOWN.length + 1);
  });
});

describe('the socket', () => {
  test('closed for longer than a refresh takes reads as not connected, and open again as connected', async () => {
    let up = true;
    const app = {
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      receiver: { client: { websocket: { isActive: () => up } } },
    };
    const { slack } = transport(app);
    await slack.serve();
    expect(slack.connected()).toBe(true);
    up = false;
    expect(slack.connected()).toBe(true);
    setSystemTime(new Date(Date.now() + 31_000));
    expect(slack.connected()).toBe(false);
    expect(slack.connectionError()).toContain('not connected');
    up = true;
    expect(slack.connected()).toBe(true);
    await slack.close();
  });
});
