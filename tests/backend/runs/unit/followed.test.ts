// A run something in the agent starts and follows itself: its card (filed as soon as Docket answers), what the follower
// reads of it, the asks only they see until passed on, their answers, and a PR that moved after its review.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Effect, Exit } from 'effect';
import { CallError } from '@agentlab/core';
import { LinkDown } from '#backend/src/features/runs/errors.ts';
import { drain } from '#backend/src/features/runs/utils/effects.ts';
import { startFollowed, type Followed } from '#backend/src/features/runs/utils/followed.ts';
import { lookAt, type RunLook } from '#backend/src/features/runs/utils/look.ts';
import {
  decide,
  fail,
  follow as takeBack,
  letGo,
  passOn,
  reportResumables,
  startRun,
  stopRun,
} from '#backend/src/features/runs/utils/owner-events.ts';
import { folder, type Brief } from '#backend/src/features/runs/utils/pipeline.ts';
import { reviewOf } from '#backend/src/features/runs/utils/review.ts';
import { Link, liveLayer, type DocketLink, type Filed } from '#backend/src/features/runs/utils/services.ts';
import { companion, handed } from '#tests/support/accounts/flows.ts';
import { dispatch, loudLog, PLAN, PR, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

const CARD: Brief = { ...dispatch().issue, identifier: 'ME-1', url: 'https://hub.example.com/docket/ME-1' };

const RUN: Followed = {
  runId: 'run1',
  name: 'app#3',
  title: 'Fix the login loop',
  body: 'The login redirects twice.',
  task: 'The task: stop the login redirecting twice.',
  url: 'https://github.com/acme/app/issues/3',
  settings: { repo: 'app', plans: 'risky', merge: 'ask', rounds: 3 },
};

// lost: Docket files it, and its reply never arrives; die: the agent stops in the middle of asking
type Filing = 'card' | 'down' | 'old' | 'gone' | 'lost' | 'die';

interface Opened {
  w: World;
  filed: string[]; // the run ids Docket was asked to file and heard
  filing: { now: Filing };
}

async function world(filing: Filing = 'card'): Promise<Opened> {
  const w = await World.open();
  worlds.push(w);
  const filed: string[] = [];
  const state = { now: filing };
  w.link.service.file = (input: Parameters<DocketLink['file']>[0]) =>
    Effect.suspend((): Effect.Effect<Filed, LinkDown> => {
      if (state.now === 'die') return Effect.die(new Error('the agent stopped'));
      if (state.now === 'down') return Effect.fail(LinkDown.of('file: not linked right now'));
      filed.push(input.runId);
      if (state.now === 'lost') return Effect.fail(LinkDown.of('file: no answer in 30 s'));
      return Effect.succeed(state.now === 'card' ? CARD : state.now);
    });
  return { w, filed, filing: state };
}

async function follow(w: World, over: Partial<Followed> = {}): Promise<void> {
  await w.do('start_followed', startFollowed({ ...RUN, ...over }));
}

function look(w: World): RunLook {
  const run = w.loaded();
  if (!run) throw new Error('no run');
  return lookAt(run);
}

const cardAsks = (w: World) => w.link.got.filter((r) => r.ask);

// The chat of the run that does its work, and the one that reviews, each handing over.
const hand = async (w: World, name: 'card.json' | 'review.json', data: unknown) => {
  const chats = w.chats();
  w.hand(name === 'review.json' ? chats.review : chats.work || w.t3.chats.at(-1)?.thread || '', name, data);
  await w.look();
};

async function toMergeOk(w: World): Promise<void> {
  await follow(w);
  await w.look();
  await hand(w, 'card.json', PLAN);
  await hand(w, 'card.json', PR);
  await hand(w, 'review.json', { verdict: 'approve', summary: 'good' });
}

describe('starting a followed run', () => {
  test('files its issue before its one chat starts, which gets the task; twice stays one', async () => {
    const { w, filed } = await world();
    await follow(w);
    await w.look();
    await follow(w);
    await w.look();
    expect(filed).toEqual(['run1']);
    expect(w.t3.chats).toHaveLength(1);
    expect(w.t3.chats[0]?.title).toStartWith('ME-1 ');
    expect(w.t3.chats[0]?.message).toContain(RUN.task);
    expect(w.t3.grouped).toEqual([]); // what follows it groups its chat
    expect(look(w)).toMatchObject({ stage: 'planning', card: CARD.url });
    expect(w.link.got.every((r) => r.runId === 'run1')).toBe(true);
    expect(w.facts()?.branch).toMatch(/^fix\/the-login-loop-[0-9a-z]+$/);
  });

  test('two of one name are on branches of their own', async () => {
    const { w } = await world();
    await follow(w);
    await follow(w, { runId: 'run2' });
    expect(w.facts('run2')?.branch).not.toBe(w.facts('run1')?.branch);
  });

  test.each(['down', 'lost'] as const)('with Docket %s it starts anyway, and its card comes later', async (how) => {
    const { w, filing } = await world(how);
    await follow(w);
    await w.look();
    expect(look(w)).toMatchObject({ stage: 'planning', card: '' });
    expect(w.link.got).toEqual([]); // Docket hears nothing of it yet

    filing.now = 'card';
    await w.later('2 minutes');
    expect(look(w)).toMatchObject({ stage: 'planning', card: CARD.url });
    expect(w.link.got[0]).toMatchObject({ stage: 'planning', caughtUp: true });
  });

  test('one over before its card is filed still files it, and says how it ended', async () => {
    const { w, filing } = await world('down');
    await follow(w);
    await w.look();
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('30 minutes');
    expect(look(w).stage).toBe('stopped');

    filing.now = 'card';
    await w.later('10 minutes');
    expect(look(w).card).toBe(CARD.url);
    expect(w.link.got.at(-1)).toMatchObject({ stage: 'stopped', caughtUp: true, halt: { state: 'halted' } });
  });

  test('one stopped with nothing left to do says why once its chats are settled, and not when it is started again', async () => {
    const { w } = await world();
    await follow(w);
    await w.look();
    await w.do('stop', stopRun('run1', 'the watch', 'Fixed already by #9.'));
    await w.later('30 minutes');
    const closing = w.link.got.filter((r) => 'closes' in r);
    expect(closing.map((r) => [r.stage, r.closes])).toEqual([['stopped', 'Fixed already by #9.']]);
    await w.do('start', startRun({ ...dispatch(), runId: 'run1' }));
    await w.look();
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('30 minutes');
    expect(w.link.got.at(-1)).toMatchObject({ stage: 'stopped' });
    expect(w.link.got.at(-1)).not.toHaveProperty('closes');
  });

  test('one over for a week is no longer filed', async () => {
    const { w, filed, filing } = await world('down');
    await follow(w);
    await w.look();
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    filing.now = 'card';
    await w.pass('8 days');
    await w.later('1 hour');
    expect([filed, look(w).card]).toEqual([[], '']);
  });

  test('one written when the agent stopped is filed by the drain a start does', async () => {
    const { w, filing } = await world('die');
    await w.do('start_followed', Effect.exit(startFollowed(RUN)));
    expect(w.row()).toBeDefined();
    filing.now = 'card';
    await w.do('effects', drain('run1', 'file'));
    expect(look(w).card).toBe(CARD.url);
  });

  test('one whose card its owner deleted is not asked for again', async () => {
    const { w, filed } = await world('gone');
    await follow(w);
    await w.pass('3 hours');
    await w.settle();
    expect([filed, look(w).card]).toEqual([['run1'], '']);
  });

  test('a Docket from before the call gives no card and hears nothing of the run; it is asked hourly', async () => {
    const { w, filed, filing } = await world('old');
    await follow(w);
    await w.look();
    expect(look(w)).toMatchObject({ stage: 'planning', card: '' });
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('10 minutes');
    await w.do('resumables', reportResumables());
    await w.look();
    expect(look(w).stage).toBe('stopped');
    expect([w.link.got, filed]).toEqual([[], ['run1']]);

    filing.now = 'card';
    await w.later('1 hour');
    expect(look(w).card).toBe(CARD.url);
  });

  test('the live link reads a 404 as a Docket that takes none, a 410 as a deleted card, else as down', async () => {
    const { w } = await world();
    const filing = (error: CallError) => {
      const live = liveLayer({ ...w.deps, link: () => ({ file: () => Promise.reject(error) }) as never });
      const asked = Link.use((link) => link.file({ runId: 'run1', title: 't', body: '' }));
      return w.do('file', Effect.exit(asked.pipe(Effect.provide(live))));
    };
    expect(await filing(new CallError(404, 'no such call', ''))).toEqual(Exit.succeed('old'));
    expect(await filing(new CallError(410, 'deleted', ''))).toEqual(Exit.succeed('gone'));
    expect(Exit.isFailure(await filing(new CallError(0, 'not linked', '')))).toBe(true);
  });
});

describe('following it', () => {
  test('look says where it stands at every stage, with its PR and chats', async () => {
    const { w } = await world();
    w.github.pr.statusCheckRollup = [{ conclusion: 'SUCCESS' }];
    await follow(w, { settings: { ...RUN.settings, plans: 'always' } });
    expect(look(w)).toMatchObject({ stage: 'queued', ask: null, pr: null, chats: [], ended: '' });
    await w.look();
    expect(look(w)).toMatchObject({ stage: 'planning', ask: null, chats: ['t1'] });
    await hand(w, 'card.json', PLAN);
    expect(look(w)).toMatchObject({ stage: 'plan_ok', ask: { kind: 'plan' } });
    expect(look(w).ask?.text).toContain('Read the redirect');
    await w.do('decide', decide({ runId: 'run1', ask: 'plan', yes: true, by: 'owner' }));
    await w.look();
    expect(look(w)).toMatchObject({ stage: 'working', ask: null });
    await hand(w, 'card.json', PR);
    expect(look(w)).toMatchObject({ stage: 'reviewing', pr: { repo: 'acme/app', number: 12 }, chats: ['t1', 't2'] });
    await hand(w, 'review.json', { verdict: 'changes', summary: 'one bug' });
    expect(look(w)).toMatchObject({ stage: 'fixing', review: { summary: 'one bug' } });
    await hand(w, 'card.json', { pr: 'acme/app#12', fixed: true });
    await hand(w, 'review.json', { verdict: 'approve', summary: 'good' });
    expect(look(w)).toMatchObject({
      stage: 'merge_ok',
      ask: { kind: 'merge' },
      review: { head: 'c0ffee1', summary: 'good' },
      ci: 'passing',
      hold: '',
    });
    w.github.pr.statusCheckRollup = [{ conclusion: '', status: 'IN_PROGRESS' }];
    await w.do('decide', decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' }));
    await w.look();
    expect(look(w)).toMatchObject({ stage: 'merging', ask: null });
    w.github.pr.statusCheckRollup = [{ conclusion: 'SUCCESS' }];
    await w.later('1 minute');
    expect(look(w)).toMatchObject({ stage: 'merged', ask: null });
  });

  test('look says why one stopped or failed', async () => {
    const stopped = (await world()).w;
    await follow(stopped);
    await stopped.look();
    stopped.t3.stopIgnored = true;
    await stopped.do('stop', stopRun('run1', 'owner'));
    await stopped.look();
    expect(look(stopped)).toMatchObject({ stage: 'stopping', ended: 'stopped by owner' });
    stopped.t3.stopIgnored = false;
    stopped.t3.finish('t1');
    await stopped.later('10 minutes');
    expect(look(stopped).stage).toBe('stopped');

    const failed = (await world()).w;
    await follow(failed);
    await failed.do('fail', fail('run1', 'no repository'));
    await failed.look();
    expect(look(failed)).toMatchObject({ stage: 'failed', ended: 'no repository' });
  });

  test('an ask is the follower’s until they pass it on to the card, and the next one is theirs again', async () => {
    const { w } = await world();
    await follow(w);
    await w.look();
    await hand(w, 'card.json', { question: 'Which provider?' });
    const ask = look(w).ask;
    expect(look(w).stage).toBe('blocked');
    expect(ask).toMatchObject({ kind: 'question', text: 'Which provider?' });
    expect(cardAsks(w)).toEqual([]);

    await w.do('pass_on', passOn('run1', 'Which provider should it use?'));
    await w.do('pass_on', passOn('run1', 'again'));
    await w.look();
    expect(cardAsks(w).map((r) => r.ask)).toEqual([{ kind: 'question', text: 'Which provider should it use?' }]);
    expect(look(w).ask?.id).toBe(ask?.id ?? ''); // still the same answer it waits on

    await w.do('decide', decide({ runId: 'run1', ask: 'question', yes: true, by: 'owner', text: 'example' }));
    await w.look();
    expect(w.t3.sent('t1').at(-1)).toContain('The answer: example\nGo on');
    expect(w.facts()).toMatchObject({ asked: '', passed: false });
    await hand(w, 'card.json', { question: 'Which region?' });
    expect(look(w).ask).toMatchObject({ text: 'Which region?' });
    expect(look(w).ask?.id).not.toBe(ask?.id ?? '');
    expect(cardAsks(w)).toHaveLength(1);
  });

  test('passing on when nothing is asked does nothing', async () => {
    const { w } = await world();
    await follow(w);
    await w.look();
    const reports = w.link.got.length;
    await w.do('pass_on', passOn('run1', 'anything'));
    await w.do('pass_on', passOn('nope', 'anything'));
    await w.look();
    expect(w.link.got).toHaveLength(reports);
  });

  test('the follower’s plan answers and work brief speak as the task, not as the owner or Docket', async () => {
    const { w } = await world();
    await follow(w, { settings: { ...RUN.settings, plans: 'always' } });
    await w.look();
    await hand(w, 'card.json', PLAN);
    await w.do('decide', decide({ runId: 'run1', ask: 'plan', yes: false, by: 'owner', text: 'smaller' }));
    await w.look();
    expect(w.t3.sent('t1').at(-1)).toContain('The plan is to change: smaller');
    await hand(w, 'card.json', PLAN);
    await w.do('decide', decide({ runId: 'run1', ask: 'plan', yes: true, by: 'owner' }));
    await w.look();
    const brief = w.t3.sent('t1').at(-1) ?? '';
    expect(brief).toContain('pull request as the task says');
    expect(brief).not.toContain('Docket issue');
  });

  test('a resumed one stays its follower’s, on its branch and with its own settings, however often', async () => {
    const { w } = await world();
    await follow(w);
    await w.look();
    await hand(w, 'card.json', PLAN);
    const branch = w.facts()?.branch ?? '';
    for (let n = 0; n < 2; n += 1) {
      await w.do('stop', stopRun('run1', 'owner'));
      await w.later('1 minute');
      // Docket's Resume knows nothing of the task, and its board may have no settings of this run
      expect(await w.do('start', startRun(dispatch({ issue: CARD, resume: true })))).toBe(true);
      await w.look();
      expect(w.facts()?.branch).toBe(branch);
      expect(w.row()?.dispatch).toMatchObject({ followed: RUN.task, settings: RUN.settings });
    }
    expect(await w.do('start', startRun(dispatch({ issue: CARD, resume: true })))).toBe(true); // the start sent again
    await hand(w, 'card.json', { question: 'Which provider?' });
    expect([look(w).ask?.text, cardAsks(w)]).toEqual(['Which provider?', []]);
  });
});

describe('a pull request that moved after its review', () => {
  test('the agent’s own review chat looks again, and only a fresh yes merges the new commit', async () => {
    const { w } = await world();
    await toMergeOk(w);
    const review = `${folder(w.deps, 'run1')}/review.json`;
    w.github.pr.headRefOid = 'beef002';
    await w.later('2 minutes');
    expect(look(w)).toMatchObject({ stage: 'reviewing', ask: null });
    expect(w.t3.sent('t2').at(-1)).toContain('pushed new commits');
    expect(await Bun.file(review).exists()).toBe(false);
    const early = await w.do('decide', Effect.exit(decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' })));
    expect(Exit.isFailure(early)).toBe(true);
    await hand(w, 'review.json', { verdict: 'approve', summary: 'still good' });
    expect(look(w)).toMatchObject({ stage: 'merge_ok', review: { head: 'beef002' } });
    expect(w.github.merges).toEqual([]);
    await w.do('decide', decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' }));
    await w.look();
    expect(w.github.merges.map((m) => m.at(-1))).toEqual(['beef002']);
  });

  test('it is not reviewed again while a chat of the run is still changing it', async () => {
    const { w } = await world();
    await toMergeOk(w);
    w.t3.continues('t1'); // by itself: its owner's own message takes the run back to work (steer.test.ts)
    w.github.pr.headRefOid = 'beef002';
    await w.later('10 minutes');
    expect(look(w).stage).toBe('merge_ok');
    w.t3.finish('t1');
    await w.later('10 minutes');
    expect(look(w).stage).toBe('reviewing');
  });

  test('a companion gets a review of its own id, and the old one’s yes does not carry', async () => {
    const { w } = await world();
    w.bot = true;
    w.reviews = 'orchestrator';
    await follow(w);
    await w.look();
    await hand(w, 'card.json', PLAN);
    await hand(w, 'card.json', PR);
    companion(w, 'run1-a1-r0-review', { type: 'answer' }, { verdict: 'approve', head: 'c0ffee1' });
    await w.look();
    w.github.pr.headRefOid = 'beef002';
    await w.later('2 minutes');
    expect(handed(w).map((h) => [h.id, h.state])).toEqual([
      ['run1-a1-r0-review', 'done'],
      ['run1-a1-r1-review', 'open'],
    ]);
    expect(look(w).stage).toBe('reviewing');
    expect(w.github.merges).toEqual([]);
  });
});

describe('the commit a review covers', () => {
  test('a push during the agent’s own review is reviewed again, and only that one is offered', async () => {
    const { w } = await world();
    await follow(w);
    await w.look();
    await hand(w, 'card.json', PLAN);
    await hand(w, 'card.json', PR);
    w.github.pr.headRefOid = 'beef002';
    await hand(w, 'review.json', { verdict: 'approve', summary: 'good' });
    expect(look(w)).toMatchObject({ stage: 'reviewing', ask: null });
    expect(w.t3.sent('t2').at(-1)).toContain('pushed new commits');
    await hand(w, 'review.json', { verdict: 'approve', summary: 'still good' });
    expect(look(w)).toMatchObject({ stage: 'merge_ok', review: { head: 'beef002' } });
  });

  test('a review that names no commit is done again, once', async () => {
    const { w } = await world();
    await toMergeOk(w);
    w.deps.db.$client.run(`update runs set facts = json_set(facts, '$.review.head', '')`);
    await w.later('2 minutes');
    expect(look(w).stage).toBe('reviewing');
    await hand(w, 'review.json', { verdict: 'approve', summary: 'good' });
    await w.later('10 minutes');
    expect(look(w)).toMatchObject({ stage: 'merge_ok', review: { head: 'c0ffee1' } });
  });
});

describe('a run its follower let go', () => {
  test('asks on its card from then on, also after a new commit, until they take it back', async () => {
    const { w } = await world();
    await toMergeOk(w);
    expect(cardAsks(w)).toEqual([]);
    await w.do('let_go', letGo('run1', 'Its watch is over: merge it?'));
    await w.look();
    expect(cardAsks(w).map((r) => r.ask)).toEqual([{ kind: 'merge', text: 'Its watch is over: merge it?' }]);
    w.github.pr.headRefOid = 'beef002';
    await w.later('2 minutes');
    await hand(w, 'review.json', { verdict: 'approve', summary: 'still good' });
    expect(cardAsks(w).at(-1)?.ask?.kind).toBe('merge');
    expect(cardAsks(w)).toHaveLength(2);
  });

  test('resumed, it stays on its card until its follower takes it back', async () => {
    const { w } = await world();
    await follow(w);
    await w.look();
    await hand(w, 'card.json', PLAN);
    await w.do('let_go', letGo('run1', ''));
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    await w.do('start', startRun(dispatch({ issue: CARD, resume: true })));
    expect(w.facts()?.unfollowed).toBe(true);
    await w.do('follow', takeBack('run1'));
    expect(w.facts()?.unfollowed).toBe(false);
  });
});

describe('a review of a PR no run made', () => {
  test('its brief hands the verdict over in the given box', async () => {
    const { w } = await world();
    const brief = await w.do(
      'review_of',
      reviewOf(
        { repo: 'acme/app', number: 12, url: 'https://github.com/acme/app/pull/12' },
        { identifier: 'app#3', title: 'Fix the login loop' },
        '/tmp/box',
      ),
    );
    expect(brief).toContain('/tmp/box/review.json');
    expect(brief).toContain('for the task app#3');
  });
});
