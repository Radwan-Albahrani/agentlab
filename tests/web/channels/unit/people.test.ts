import type { PersonApp, PersonRow, Suggestion } from '@agentlab/core/hub-people';
import { appNames, filterPeople, filterSuggestions, howLine, REASON_WORDS } from '@/features/channels/utils/people';

// Every person here is made up.
const app = (appId: string, name: string, more: Partial<PersonApp> = {}): PersonApp => ({
  channel: `c-${appId}`,
  app: appId,
  id: name,
  name,
  handle: '',
  phone: '',
  link: '',
  lastMs: 0,
  gone: false,
  ...more,
});
const person = (id: string, name: string, apps: PersonApp[]): PersonRow => ({ id, name, apps });

const rami = person('p1', 'Rami Haddad', [
  app('slack', 'Rami Haddad', { link: 'certain', handle: 'rami' }),
  app('whatsapp', 'Ram gym', { link: 'certain', phone: '+49 170 0000001' }),
]);
const lena = person('p2', 'Lena Park', [
  app('slack', 'Lena Park', { link: 'auto' }),
  app('telegram', 'Lena', { link: 'auto' }),
]);
const kai = person('p3', 'Kai Berg', [app('whatsapp', 'Kai Berg')]);
const all = [rami, lena, kai];
const names = (list: PersonRow[]) => list.map((p) => p.name);

test('a person is found by a name of theirs on any app, a handle, a number or an app, ignoring case', () => {
  expect(names(filterPeople(all, ''))).toEqual(['Rami Haddad', 'Lena Park', 'Kai Berg']);
  expect(names(filterPeople(all, 'RAM gym'))).toEqual(['Rami Haddad']);
  expect(names(filterPeople(all, '@rami'.slice(1)))).toEqual(['Rami Haddad']);
  expect(names(filterPeople(all, '170 0000001'))).toEqual(['Rami Haddad']);
  expect(names(filterPeople(all, 'telegram'))).toEqual(['Lena Park']);
  expect(names(filterPeople(all, 'whatsapp'))).toEqual(['Rami Haddad', 'Kai Berg']);
  expect(names(filterPeople(all, 'nobody'))).toEqual([]);
});

test('a number is matched by its digits, and only from three of them', () => {
  expect(names(filterPeople(all, '+49-170-0000001'))).toEqual(['Rami Haddad']);
  expect(names(filterPeople(all, '49'))).toEqual([]);
});

test('a suggestion is found by either person', () => {
  const s: Suggestion = { key: 'p3:p2', a: kai, b: lena, reason: 'partial' };
  expect(filterSuggestions([s], 'lena')).toEqual([s]);
  expect(filterSuggestions([s], 'kai')).toEqual([s]);
  expect(filterSuggestions([s], 'rami')).toEqual([]);
});

test('a person’s apps are each named once, in order', () => {
  expect(appNames(rami)).toEqual(['Slack', 'WhatsApp']);
  expect(appNames(person('p9', 'X', [app('slack', 'a'), app('slack', 'b')]))).toEqual(['Slack']);
});

test('how sure a person is one: the weakest link, nothing for one app', () => {
  expect(howLine(rami)).toBe('Phone or email');
  expect(howLine(lena)).toBe('Same name');
  expect(howLine(kai)).toBe('');
  const mixed = person('p8', 'Mixed', [app('slack', 'a', { link: 'certain' }), app('telegram', 'b', { link: 'auto' })]);
  expect(howLine(mixed)).toBe('Same name');
  const owner = person('p7', 'Owner', [app('slack', 'a', { link: 'owner' }), app('telegram', 'b', { link: 'owner' })]);
  expect(howLine(owner)).toBe('Linked by you');
});

test('every reason a suggestion is made has words', () => {
  expect(Object.keys(REASON_WORDS).toSorted()).toEqual(['answered-on', 'differs', 'partial', 'sent-on']);
});
