// The companion's side of a channel, end to end in one process: RemoteTransports (as the companion runs them) on top of
// the service's channel actors, with Telegram's fake underneath. What the owner writes reaches the companion with the
// ids it stored (a channel with bare ids) or qualified by channel (any other), the sync calls are answered from what
// the service said, answers go back through the actor to the app, a send never throws, files travel through the
// spool, and the companion's policy decides who may give work.
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Action, Button, Message, Vote } from '@agentlab/platform/chat';
import {
  event,
  fakeChannel as whatsappFake,
  GROUP,
  OWNER as WA_OWNER,
  payload,
  votePayload,
} from '@agentlab/platform/chat/whatsapp/fake';
import type { WhatsappTransport } from '@agentlab/platform/chat/whatsapp/transport';
import { settled } from '@agentlab/platform/chat/later';
import { RemoteTransport, type ChannelLink } from '@agentlab/platform/chat/remote';
import { fakeChannel as telegramFake, OWNER_ID } from '@agentlab/platform/chat/telegram/fake';
import type { FakeChannel } from '@agentlab/platform/chat/testing';
import type {
  Attachment,
  Channel,
  Inbound,
  Lookup,
  LookupCall,
  Policy,
  Query,
  Send,
  Sent,
} from '@agentlab/core/channels';
import { logger } from '@agentlab/platform/log';
import { ChannelActor, type ActorDeps, type Opener, type Sink } from '#backend/src/features/channels/index.ts';
import { depsOf, openMemory, seedChannel, type Memory } from '#tests/backend/support/channels/db.ts';
import { NO_HOOKS } from '#backend/src/features/channels/utils/hooks.ts';

const log = logger('remote-test', () => {});
const OWNER = String(OWNER_ID);

// The queues, in one process: each event goes straight to the companion's transport for its channel, in order.
class Direct implements Sink {
  readonly transports = new Map<string, RemoteTransport>(); // by channel id
  readonly events: Inbound[] = [];
  private chain: Promise<void> = Promise.resolve();

  deliver(_companion: string, inbound: Inbound): Promise<void> {
    this.events.push(inbound);
    const t = this.transports.get(inbound.channel);
    this.chain = this.chain.then(() => t?.deliver(inbound));
    return this.chain;
  }
}

// The companion's link, straight into the actor (production: HTTP, the outbound queue and a worker thread).
class InProcess implements ChannelLink {
  readonly actor: ChannelActor;
  readonly companion: string;
  later: Promise<Sent>[] = [];
  asked = 0; // lookups the transport had to ask for there and then

  constructor(actor: ChannelActor, companion: string) {
    this.actor = actor;
    this.companion = companion;
  }

  query(q: Query): Promise<{ result: unknown; lookups: Lookup[] }> {
    return this.actor.query(this.companion, q);
  }

  send(send: Send): Promise<Sent> {
    return this.actor.send(this.companion, send);
  }

  sendLater(send: Send): void {
    this.later.push(this.actor.send(this.companion, send));
  }

  lookupNow(calls: LookupCall[]): Lookup[] {
    this.asked += 1;
    return this.actor.lookup(this.companion, calls);
  }

  tick(conversation: string, ts: string, line: string): Promise<number> {
    return this.actor.tick(this.companion, conversation, ts, line);
  }

  policy(policy: Policy): Promise<void> {
    this.actor.policy(this.companion, policy);
    return Promise.resolve();
  }
}

function attach(companion: string, more: Partial<Attachment> = {}): Attachment {
  return { companion, name: 'Leafy', default: true, triggers: [], access: [], hooks: null, ...more };
}

interface Side {
  actor: ChannelActor;
  t: RemoteTransport;
  link: InProcess;
  fake: FakeChannel;
  heard: Message[];
  memory: Memory;
  deps: ActorDeps;
}

interface World {
  dir: string;
  sink: Direct;
  sides: Side[];
}

const worlds: World[] = [];
afterEach(async () => {
  await settled();
  for (const w of worlds.splice(0)) {
    for (const s of w.sides) {
      await s.actor.stop();
      s.memory.close();
    }
    rmSync(w.dir, { recursive: true, force: true });
  }
});

function world(): World {
  const w: World = { dir: mkdtempSync(join(tmpdir(), 'remote-')), sink: new Direct(), sides: [] };
  worlds.push(w);
  return w;
}

// A Telegram channel with Leafy attached, and Leafy's RemoteTransport for it.
async function side(
  w: World,
  id: string,
  bare: boolean,
  approve?: (b: { action: string; value: string }) => { approval: string } | { unsigned: string },
  app: 'telegram' | 'whatsapp' = 'telegram',
): Promise<Side> {
  const fakes: FakeChannel[] = [];
  const open: Opener = async (ctx) => {
    const fake = await (app === 'whatsapp' ? whatsappFake : telegramFake)(ctx);
    fakes.push(fake);
    return Object.assign(fake.transport, {
      connect: () => Promise.resolve(''),
      serve: () => new Promise<void>(() => undefined),
      connected: () => true,
      paired: () => true,
    });
  };
  const secrets = join(w.dir, 'secrets', id);
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, 'telegram-owner.txt'), OWNER);
  writeFileSync(join(secrets, 'telegram-bot-token.txt'), '123:TEST');
  writeFileSync(join(secrets, 'whatsapp-gowa.env'), 'APP_BASIC_AUTH=a:b\n');
  const channel: Channel = { id, app, owner: 'sam', label: id, attach: [attach('leafy')] };
  const memory = openMemory();
  const paths = { secrets: join(w.dir, 'secrets'), spool: join(w.dir, 'spool') };
  const deps = depsOf(memory.db, {
    log,
    sink: w.sink,
    hooks: NO_HOOKS,
    open,
    paths,
    watchMs: 60_000,
    ...(approve ? { approve } : {}),
  });
  seedChannel(deps, channel);
  const actor = new ChannelActor(channel, deps);
  const link = new InProcess(actor, 'leafy');
  const t = new RemoteTransport({
    channel: id,
    app,
    bare,
    link,
    spool: join(w.dir, 'spool', 'leafy'),
    files: join(w.dir, 'files'),
    agentFiles: '/workspace/.companion/leafy',
    log,
  });
  const heard: Message[] = [];
  t.onMessage((m) => {
    heard.push(m);
    return Promise.resolve();
  });
  w.sink.transports.set(id, t);
  await actor.start();
  await t.connect();
  const s: Side = { actor, t, link, fake: fakes[0] as FakeChannel, heard, memory, deps };
  w.sides.push(s);
  return s;
}

test('a WhatsApp poll goes out through the channel and its votes reach the companion that posted it', async () => {
  const s = await side(world(), 'leafy-whatsapp', true, undefined, 'whatsapp');
  const votes: Vote[] = [];
  s.t.onVote((v) => {
    votes.push(v);
  });
  const ts = (await s.t.sendPoll(WA_OWNER, 'Lunch?', ['Pizza', 'Sushi'], false)) ?? '';
  expect(ts).not.toBe('');
  const transport = s.fake.transport as WhatsappTransport;
  await transport.handleEvent(event('message', votePayload(transport.waId(WA_OWNER, ts), ['Sushi'])));
  await settled();
  expect(votes.map((v) => [v.channel, v.ts, v.user, v.picks.length])).toEqual([[WA_OWNER, ts, WA_OWNER, 1]]);
});

test("the floor lets a poll's result, and only that, into a group quiet for days", async () => {
  const s = await side(world(), 'leafy-whatsapp', true, undefined, 'whatsapp');
  const transport = s.fake.transport as WhatsappTransport;
  await transport.handleEvent(event('message', payload('/leafy a poll', { chat: GROUP })));
  await settled();
  const ts = (await s.t.sendPoll(GROUP, 'Lunch?', ['Pizza', 'Sushi'], false)) ?? '';
  setSystemTime(new Date(Date.now() + 3 * DAY_MS));
  expect(await s.t.post(GROUP, null, 'hello')).toBeNull();
  expect(await s.t.post(GROUP, ts, 'hello')).toBeNull();
  expect(s.t.lastError()).toContain('only in a chat that wrote to it');
  expect(await s.t.post(GROUP, ts, 'Pizza wins', { pollNote: 'result' })).not.toBeNull();
  expect(await s.t.post(GROUP, ts, 'Pizza wins', { pollNote: 'result' })).toBeNull();
  setSystemTime();
});

test('a group is found, made once and changed through the channel', async () => {
  const s = await side(world(), 'leafy-whatsapp', true, undefined, 'whatsapp');
  const [team] = await s.t.findGroups('team');
  expect(team).toMatchObject({ id: GROUP, admin: true, made: false });
  const change = { action: 'create' as const, group: '', name: 'Trip', people: ['491700000002@s.whatsapp.net'] };
  const done = await s.t.changeGroup({ ...change, key: 'one' });
  expect(done).toMatchObject({ done: change.people, missed: [], unchecked: false });
  expect((await s.t.findGroups('Trip'))[0]?.made).toBe(true);
  // the made group takes the owner's message once it is opened for it, as a contact's chat does
  expect(await s.t.post(done?.group ?? '', null, 'hi')).toBeNull();
  await s.t.openDm(done?.group ?? '');
  expect(await s.t.post(done?.group ?? '', null, 'hi')).toBeTruthy();
  expect(await s.t.changeGroup({ ...change, key: 'one' })).toBeNull();
  expect(s.t.lastError()).toContain('not done again');
});

describe('a channel with bare ids: the ids the companion stored keep resolving', () => {
  test('the owner writes, the companion hears it with bare ids and answers in the same chat', async () => {
    const w = world();
    const s = await side(w, 'leafy-telegram', true);
    expect(s.t.connected()).toBe(true);
    expect(s.t.owner()).toBe(OWNER);
    expect(s.t.dmOwner()).toBe(OWNER);
    await s.fake.ownerWrites('what is on today');
    await settled();
    expect(s.heard.map((m) => [m.channel, m.user, m.text])).toEqual([[OWNER, OWNER, 'what is on today']]);
    const asked = s.link.asked;
    expect(s.t.isDm(OWNER)).toBe(true); // told with the message: nothing asked there and then
    expect(s.t.name(OWNER)).not.toBe('');
    expect(s.link.asked).toBe(asked);
    const ts = await s.t.post(OWNER, null, 'Three meetings.');
    expect(ts).not.toBeNull();
    expect(s.fake.sent()).toContain('Three meetings.');
  });

  test("the owner's press of a watch's button reaches the companion with the approval the service signed", async () => {
    const w = world();
    const s = await side(w, 'leafy-telegram', true, (b) => ({ approval: `signed:${b.action}:${b.value}` }));
    const pressed: Action[] = [];
    s.t.onAction(/watch_/u, (a) => {
      pressed.push(a);
      return Promise.resolve();
    });
    const buttons: Button[] = [['watch_merge', 'Merge', 'w1|h1|c1', 'primary']];
    const ts = (await s.t.post(OWNER, null, 'Merge it?', { buttons })) ?? '';
    const press = { action: 'watch_merge', value: 'w1|h1|c1', user: OWNER, channel: OWNER, ts, thread: null };
    await s.actor.pressed(press);
    await settled();
    expect(pressed.map((a) => [a.user, a.action, a.approval])).toEqual([
      [OWNER, 'watch_merge', 'signed:watch_merge:w1|h1|c1'],
    ]);
  });

  test('a press the service could not sign reaches the companion saying why', async () => {
    const w = world();
    const s = await side(w, 'leafy-telegram', true, () => ({ unsigned: 'approval key not installed' }));
    const pressed: Action[] = [];
    s.t.onAction(/watch_/u, (a) => {
      pressed.push(a);
      return Promise.resolve();
    });
    const buttons: Button[] = [['watch_confirm', 'Allow', 'w1||s1', 'primary']];
    const ts = (await s.t.post(OWNER, null, 'Allow it?', { buttons })) ?? '';
    await s.actor.pressed({ action: 'watch_confirm', value: 'w1||s1', user: OWNER, channel: OWNER, ts, thread: null });
    await settled();
    expect(pressed.map((a) => [a.approval, a.unsigned])).toEqual([[undefined, 'approval key not installed']]);
  });

  test('a call the service never answered is asked for there and then', async () => {
    const w = world();
    const s = await side(w, 'leafy-telegram', true);
    const asked = s.link.asked;
    expect(s.t.isDm('-100999')).toBe(false);
    expect(s.link.asked).toBe(asked + 1);
    expect(s.t.isDm('-100999')).toBe(false); // remembered
    expect(s.link.asked).toBe(asked + 1);
  });

  test('a message link is asked of the app, which knows none on Telegram', async () => {
    const w = world();
    const s = await side(w, 'work-telegram', false);
    const asked = s.link.asked;
    expect(s.t.messageAt('https://t.me/c/1/2')).toBeNull();
    expect(s.link.asked).toBe(asked + 1);
  });
});

describe("looking a person up through the service, as the companion's transport does", () => {
  test('the people to prefer go with the name, and an email is a read the app answers', async () => {
    const w = world();
    const s = await side(w, 'work-telegram', false);
    expect(s.t.findUser('12345', [`work-telegram/12345`])).toEqual(['work-telegram/12345', '']);
    expect(s.t.findUser('nobody', ['work-telegram/1'])[0]).toBeNull();
    const [id, why] = await s.t.userByEmail('ali@example.test');
    expect(id).toBeNull();
    expect(why).toBe('Telegram does not look people up by email: use their name, @username or id.');
  });
});

describe('two channels of one app: ids qualified by channel never mix', () => {
  test("each channel's messages carry its own prefix, and an answer goes back only on its own channel", async () => {
    const w = world();
    const home = await side(w, 'leafy-telegram', true);
    const work = await side(w, 'work-telegram', false);
    await work.fake.ownerWrites('from work');
    await settled();
    expect(work.heard.map((m) => [m.channel, m.user])).toEqual([[`work-telegram/${OWNER}`, `work-telegram/${OWNER}`]]);
    expect(home.heard).toEqual([]);
    expect(work.t.owner()).toBe(`work-telegram/${OWNER}`);
    await work.t.post(`work-telegram/${OWNER}`, null, 'answered at work');
    expect(work.fake.sent()).toContain('answered at work');
    expect(home.fake.sent()).not.toContain('answered at work');
  });
});

describe('sends never throw', () => {
  test('a paused channel refuses with its reason, kept for lastError', async () => {
    const w = world();
    const s = await side(w, 'leafy-telegram', true);
    await s.actor.control('PAUSE');
    expect(await s.t.post(OWNER, null, 'hello')).toBeNull();
    expect(s.t.lastError()).toContain('paused');
    expect(s.fake.sent()).not.toContain('hello');
  });

  test('a link that fails is a refusal, not an exception', async () => {
    const w = world();
    const s = await side(w, 'leafy-telegram', true);
    s.link.send = () => Promise.reject(new Error('the service is down'));
    expect(await s.t.post(OWNER, null, 'hello')).toBeNull();
    expect(s.t.lastError()).toContain('the service is down');
  });
});

test("files go out through the companion's spool folder, which is cleared after", async () => {
  const w = world();
  const s = await side(w, 'leafy-telegram', true);
  const file = join(w.dir, 'report.txt');
  writeFileSync(file, 'numbers');
  await s.t.upload(OWNER, null, [file], 'the report');
  expect(readdirSync(join(w.dir, 'spool', 'leafy', 'out'))).toEqual([]);
});

test("the companion's policy is the channel's: who may give work, dry run", async () => {
  const w = world();
  const s = await side(w, 'leafy-telegram', true);
  const policy: Policy = { access: ['2002'], dryRun: false };
  await s.t.pushPolicy(policy);
  expect(s.deps.policies.of('leafy-telegram', 'leafy')).toEqual(policy);
});
