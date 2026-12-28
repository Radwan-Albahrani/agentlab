// What a watch tells its owner as pushes: each ask once, and, for an agent with no companion, its outcomes.
import type { watchOwner, WatchView } from '@agentlab/core/watch';
import type { Output } from '@agentlab/core';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Effect } from 'effect';
import { carryWatches } from '#backend/src/features/inbox/index.ts';
import { testHub, viewAs, type TestHub } from '#tests/backend/support/hub/harness.ts';
import { fakeWatches } from '#tests/backend/support/hub/watches.ts';

type Notice = Output<typeof watchOwner.notices>['items'][number];

const SUB = { endpoint: 'https://push.example.com/send/lab', keys: { p256dh: 'x'.repeat(12), auth: 'x'.repeat(12) } };

let t: TestHub;
beforeEach(() => {
  t = testHub();
  // lab (no companion) and sara (one) are both hers
  Effect.runSync(t.hub.push.subscribe('sara@example.com', SUB));
  t.hub.push.update('sara@example.com', { device_key: 'sarakey' });
});

const carry = (agent: string): Promise<void> => carryWatches(viewAs(t).services, agent);

const needsSignin = (): WatchView => {
  const w = fakeWatches(Date.now()).find((x) => x.state === 'needs_you');
  if (!w) throw new Error('no such fixture');
  return { ...w, batch: null, hits: [], need: { kind: 'signin', server: 'errors', detail: '' } };
};

// lab's watches become these; an act on one drops the list the hub keeps
const watchesBecome = async (list: WatchView[]): Promise<void> => {
  t.up.watches['lab'] = list;
  await viewAs(t)
    .services.agents.watch('lab', { act: { id: list[0]?.id ?? '', action: 'check', by: '' } })
    .catch(() => undefined);
};

const notice = (id: string, kind: Notice['kind'], tone: Notice['tone'], created = Date.now() + 1000): Notice => ({
  id,
  watch: 'w1',
  kind,
  tone,
  text: `words of ${id}`,
  owner: '',
  about: '',
  hit: '',
  pr: { title: 'Faster checkout', url: '', repo: 'acme/api', number: 7 },
  hub: '',
  called: null,
  buttons: [],
  author: null,
  created,
});

describe('what a watch asks', () => {
  test('is pushed to its owner once, and again when what it asks changes', async () => {
    const w = needsSignin();
    t.up.watches['lab'] = [w];
    await carry('lab');
    await carry('lab');
    expect(t.background.pushes.map((p) => [p.person, p.message['url']])).toEqual([
      ['sara@example.com', `/agents/lab?watch=${w.id}#watches`],
    ]);
    expect(t.background.pings.map((p) => [p.person, p.kind])).toEqual([['sara@example.com', 'ask']]);
    await watchesBecome([{ ...w, need: { kind: 'connect', server: 'logs', detail: '' } }]);
    await carry('lab');
    expect(t.background.pushes).toHaveLength(2);
    expect(t.background.pings).toHaveLength(2);
  });

  test('an answered one is not told, and one asked again is', async () => {
    const w = needsSignin();
    t.up.watches['lab'] = [w];
    await carry('lab');
    await watchesBecome([{ ...w, state: 'watching', need: null }]);
    await carry('lab');
    expect(t.background.pings).toHaveLength(1);
    await watchesBecome([w]);
    await carry('lab');
    expect(t.background.pings).toHaveLength(2);
  });

  test('a step only a person can do is asked until it is done, without its command in the push', async () => {
    const step = { id: 's1', hits: [], text: 'Run the backfill', command: 'bin/backfill --all', why: '', by: 0 };
    const open = { ...step, doneAt: 0, doneBy: '' };
    const w: WatchView = { ...needsSignin(), state: 'watching', need: null, releasedAt: Date.now(), steps: [open] };
    t.up.watches['lab'] = [w];
    await carry('lab');
    await carry('lab');
    expect(t.background.pings.map((p) => p.kind)).toEqual(['ask']);
    expect(JSON.stringify([t.background.pings, t.background.pushes])).toContain('Run the backfill');
    expect(JSON.stringify([t.background.pings, t.background.pushes])).not.toContain('bin/backfill');
    await watchesBecome([{ ...w, steps: [{ ...open, doneAt: Date.now(), doneBy: 'sara' }] }]);
    await carry('lab');
    expect(t.hub.sent.watchAsked('lab')).toEqual([]);
  });

  test('a decision is pushed as its question, with the recommended option and why', async () => {
    const decision = {
      why: 'They are removed by themselves.',
      options: ['Let them expire', 'Ask support'].map((label) => ({ label, effect: 'x', work: false })),
    };
    const step = { id: 'd1', hits: [], text: 'Remove them now?', command: '', why: '', by: 0, doneAt: 0, doneBy: '' };
    const w: WatchView = {
      ...needsSignin(),
      state: 'watching',
      need: null,
      releasedAt: Date.now(),
      steps: [{ ...step, decision }],
    };
    t.up.watches['lab'] = [w];
    await carry('lab');
    expect(t.background.pushes.at(-1)?.message).toMatchObject({
      title: 'Remove them now?',
      body: `#${w.number} in ${w.repo}: Let them expire is recommended. They are removed by themselves.`,
    });
  });

  test("an agent that doesn't answer keeps what was told", async () => {
    t.up.watches['lab'] = [needsSignin()];
    await carry('lab');
    t.up.down.add('lab');
    await watchesBecome(t.up.watches['lab']);
    await carry('lab').catch(() => undefined);
    t.up.down.delete('lab');
    await carry('lab');
    expect(t.background.pings).toHaveLength(1);
  });
});

describe('outcomes', () => {
  test('with no companion the hub tells the outcomes, once, and marks every notice posted', async () => {
    t.up.notices['lab'] = [
      notice('start', 'started', 'watch'),
      notice('live', 'released', 'live'),
      notice('broke', 'severe', 'alarm'),
      notice('ok', 'claim', 'good'),
      notice('ask', 'needs', 'ask'),
      notice('ready', 'fix', 'fix'),
      notice('failed', 'fix', 'warn'),
      notice('end', 'summary', 'good'),
    ];
    await carry('lab');
    await carry('lab');
    expect(t.background.pings.map((p) => p.body)).toEqual(['words of broke', 'words of failed', 'words of end']);
    expect(t.background.pushes.map((p) => p.person)).toEqual([
      'sara@example.com',
      'sara@example.com',
      'sara@example.com',
    ]);
    expect(t.up.notices['lab']).toEqual([]);
  });

  test('with a companion the asks and the notices are left to it', async () => {
    t.up.watches['sara'] = [needsSignin()];
    t.up.notices['sara'] = [notice('broke', 'severe', 'alarm')];
    await carry('sara');
    expect([t.background.pings, t.background.pushes]).toEqual([[], []]);
    expect(t.up.notices['sara']).toHaveLength(1);
  });

  test('a backlog from before is dropped, never sent in a burst', async () => {
    t.up.notices['lab'] = [notice('old', 'summary', 'good', Date.now() - 60_000)];
    await carry('lab');
    setSystemTime(Date.now() + 3 * DAY_MS);
    t.up.notices['lab'] = [notice('stale', 'summary', 'good', Date.now() - 2 * DAY_MS)];
    await carry('lab');
    expect(t.background.pings).toEqual([]);
    expect(t.up.notices['lab']).toEqual([]);
  });

  test('a mark that never reaches the agent tells nothing twice', async () => {
    t.up.notices['lab'] = [notice('end', 'summary', 'good')];
    await carry('lab');
    t.up.notices['lab'] = [notice('end', 'summary', 'good', t.hub.sent.watchSince('lab'))];
    await carry('lab');
    expect(t.background.pings).toHaveLength(1);
  });
});
