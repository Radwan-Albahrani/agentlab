// Every task says who started it, how, and who approved it: the hub's audit (publish.card).
import { fresh, receive, ROUTE, setSettings, slack, t3Quiet } from './harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { useSlack } from '../src/chat/slack-ref.ts';
import * as errands from '../src/errands.ts';
import * as inbox from '../src/inbox.ts';
import * as projects from '../src/projects.ts';
import * as publish from '../src/publish.ts';
import * as routing from '../src/routing.ts';
import { key, state } from '../src/state.ts';
import * as t3 from '../src/t3.ts';
import * as tasks from '../src/tasks.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  t3Quiet();
  projects.useProfiles(() => new Map());
  if (slack) spyOn(slack, 'threadMessages').mockResolvedValue([]);
});
afterEach(() => {
  projects.useProfiles(null);
  mock.restore();
});

function auditOf(ch: string, ts: string): [string, string, string] {
  const k = key(ch, ts);
  const c = publish.card(k, state.tasks[k]);
  return [c.started_by, c.via, c.approved_by];
}

test("the owner's own tasks are theirs", async () => {
  await tasks.start('D_OWNER', '10.1', '10.1', 'check the queue');
  await tasks.start('C_RANDOM', '11.1', '11.1', '<@BCOMPANION> fix it');
  expect(auditOf('D_OWNER', '10.1')).toEqual(['', 'in a DM', '']);
  expect(auditOf('C_RANDOM', '11.1')).toEqual(['', 'in #random', '']); // the fake names its channels
});

test('a colleague with access is named', async () => {
  setSettings({ access: ['U_SALAH'] });
  await receive(
    routing.route,
    { channel: 'C_RANDOM', ts: '12.1', user: 'U_SALAH', text: '<@BCOMPANION> make the logo bigger' },
    true,
  );
  expect(auditOf('C_RANDOM', '12.1')).toEqual(['Salah', 'in #random', '']); // C1: the bot is not in it here
  const k = key('C_RANDOM', '12.1');
  expect(publish.card(k, state.tasks[k] as never).requester).toBe('Salah');
});

test('an approved request names who asked, where, and who approved', async () => {
  setSettings({ requests_channel: 'C_TECH' }); // a channel the bot is in (the fake's C_REQ is not)
  delete state.inbox;
  await receive(
    routing.route,
    { channel: 'C_TECH', ts: '13.1', user: 'U_SALAH', text: '<@BCOMPANION> rename the report' },
    true,
  );
  await inbox.decide(key('C_TECH', '13.1'), true);
  expect(auditOf('C_TECH', '13.1')).toEqual(['Salah', 'in the requests channel #ask-tech', 'Sam']);
});

test('an errand is for the colleague and started by whoever triggered it', async () => {
  spyOn(t3, 'startThread').mockResolvedValue(['T_E', '']);
  const p = { ch: 'C1', ts: '14.1', thread_ts: null, user: 'U_SALAH', im: false, texts: ['the invoices'] };
  await errands.track({ ...p, tagged: true } as never, 'D_OWNER', '14.2', 'T_E', 'Salah: invoices', 'f', '', ROUTE);
  await errands.track(p as never, 'D_OWNER', '14.3', 'T_E', 'Salah: invoices', 'f', '', ROUTE);
  const tagged = publish.card('a', state.tasks[key('D_OWNER', '14.2')]);
  const noticed = publish.card('b', state.tasks[key('D_OWNER', '14.3')]);
  expect([tagged.kind, tagged.requester, tagged.started_by, tagged.via]).toEqual([
    'errand',
    'Salah',
    '',
    'by your tag on their message',
  ]);
  expect([noticed.started_by, noticed.via]).toEqual(['Salah', 'noticed in team mode']);
});
