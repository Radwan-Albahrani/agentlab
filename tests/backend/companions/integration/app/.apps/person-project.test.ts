// A person's project is theirs on every app the owner's people list joins: set on WhatsApp, their Slack ask starts there.
import { agent, freshApps, onSlack, onWhatsapp, setSettings, wa } from './harness.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { plugList, type TestPeople } from './people-port.ts';
import { projects } from '#backend/src/features/chats/index.ts';
import { config } from '#tests/backend/support/companion/env.ts';
import { FRIEND } from '@agentlab/platform/chat/whatsapp/fake';

let people: TestPeople;

beforeEach(async () => {
  await freshApps();
  projects.useProfiles(
    () =>
      new Map(
        ['platform', 'shop'].map((name) => [
          name,
          { title: name, root: `/workspace/${name}`, names: new Set([name]), vocab: new Set<string>() },
        ]),
      ),
  );
  setSettings({ default_project: '/workspace/platform', access: ['U_ALI'], person_projects: {} });
  await wa.refreshContacts();
  people = plugList();
  people.refresh();
});
afterEach(() => {
  people.close();
  projects.useProfiles(null);
});

// The list's person holding the identity `id`.
function personOf(id: string): string {
  const found = people.list.everyone().find((p) => p.apps.some((a) => a.id === id));
  if (!found) throw new Error(`nobody is ${id}`);
  return found.id;
}

test('a person linked across apps gets their project on each, and clearing takes it from both', async () => {
  people.list.act({ do: 'merge', a: personOf(FRIEND), b: personOf('U_ALI') });
  const log = agent();
  await onWhatsapp('/leafy /assign shop', { chat: FRIEND });
  expect(config.stored('person_projects')).toEqual({ [FRIEND]: '/workspace/shop' });
  await onSlack('C_TECH', '801.1', 'U_ALI', 'the totals look wrong', true);
  expect(log.started.map(([project]) => project)).toEqual(['/workspace/shop']);
  await onWhatsapp('/leafy /assign auto', { chat: FRIEND });
  await onSlack('C_TECH', '802.1', 'U_ALI', 'the totals look wrong', true);
  expect(log.started.map(([project]) => project)).toEqual(['/workspace/shop', '/workspace/platform']);
});

test('an identity linked to nobody has only its own', async () => {
  const log = agent();
  await onWhatsapp('/leafy /assign shop', { chat: FRIEND });
  await onSlack('C_TECH', '803.1', 'U_ALI', 'the totals look wrong', true);
  expect(log.started.map(([project]) => project)).toEqual(['/workspace/platform']);
});
