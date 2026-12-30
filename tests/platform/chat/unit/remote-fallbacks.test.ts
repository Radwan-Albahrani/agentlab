// A remote transport whose service never answered a lookup (a cold cache, the link down) still keeps a phone number from
// the agent and reads a WhatsApp chat as a person's, not as a group's.
import { expect, test } from 'bun:test';
import type { ChannelLink } from '#packages/platform/src/chat/remote/transport.ts';
import { RemoteTransport } from '#packages/platform/src/chat/remote/transport.ts';
import { NO_NAME } from '#packages/platform/src/chat/limits.ts';
import { logger } from '#packages/platform/src/log/index.ts';

const silent: ChannelLink = {
  query: () => Promise.resolve({ result: null, lookups: [] }),
  send: () => Promise.reject(new Error('nothing is sent')),
  sendLater: () => undefined,
  tick: () => Promise.resolve(0),
  lookupNow: () => [],
  policy: () => Promise.resolve(),
};

const remote = (app: 'whatsapp' | 'slack') =>
  new RemoteTransport({
    channel: 'c1',
    app,
    bare: true,
    link: silent,
    spool: '/nonexistent/spool',
    files: '/nonexistent/files',
    agentFiles: '/workspace/.companion/leafy',
    log: logger('remote-fallbacks', () => {}),
  });

test('a channel still connecting after a restart is no problem; one that is down is', async () => {
  const failing = (name: string) =>
    new RemoteTransport({
      channel: 'c1',
      app: 'slack',
      bare: true,
      link: { ...silent, query: () => Promise.reject(Object.assign(new Error('not there'), { name })) },
      spool: '/nonexistent/spool',
      files: '/nonexistent/files',
      agentFiles: '/workspace/.companion/leafy',
      log: logger('remote-fallbacks', () => {}),
    });
  expect(await failing('ChannelAway').checkSetup()).toEqual([]);
  expect((await failing('Error').checkSetup()).at(0)?.[0]).toContain('is not connected');
});

test('an unanswered name lookup on WhatsApp reads as a contact with no saved name, never a number', () => {
  expect(remote('whatsapp').nameForAgent('4917000000002@s.whatsapp.net')).toBe(NO_NAME);
});

test("an unanswered kind lookup on WhatsApp reads as a person's chat, on another app as a group", () => {
  expect(remote('whatsapp').contextKind('4917000000002@s.whatsapp.net')).toBe('person');
  expect(remote('slack').contextKind('C1')).toBe('group');
});
