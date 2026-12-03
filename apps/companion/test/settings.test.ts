import { fresh, setSettings } from './harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { autoRetry, mode, publishChannel } from '../src/config.ts';
import { missingScopes, wantedScopes } from '../src/chat/slack.ts';

beforeEach(fresh);

test('defaults', () => {
  expect(mode()).toBe('tag');
  expect(autoRetry()).toBe(true);
  expect(publishChannel()).toBe('C_UPDATES');
});

test('a change on the page is picked up without a restart', () => {
  setSettings({ mode: 'team', auto_retry: false, publish_channel: 'C123' });
  expect([mode(), autoRetry(), publishChannel()]).toEqual(['team', false, 'C123']);
});

test('an invalid choice falls back to the default', () => {
  setSettings({ mode: 'bogus' });
  expect(mode()).toBe('tag');
});

test('an empty channel is no channel', () => {
  setSettings({ publish_channel: '  ' });
  expect(publishChannel()).toBe('');
});

test('scopes the manifest asks for but slack did not grant are named', () => {
  const bot = wantedScopes('bot');
  expect(bot).toContain('im:read');
  expect(bot).toContain('chat:write');
  expect(wantedScopes('user')).toContain('channels:read');
  expect(missingScopes(bot.filter((s) => s !== 'im:read').join(','), 'bot')).toEqual(['im:read']);
  expect(missingScopes(`${bot.join(',')},links:read`, 'bot')).toEqual([]);
  expect(missingScopes(null, 'bot')).toEqual([]); // unknown: no headers
});
