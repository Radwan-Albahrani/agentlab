import type { AgentCard, NowAgent } from '../api/types';
import { entryOf, fleetOf, summaryOf } from './fleet';
import { timeOfDay } from './format';

const at = 1_800_000_000;
const idle: NowAgent = {
  name: 'sara',
  chat: '',
  running: 0,
  background: 0,
  waiting: 0,
  done: 0,
  failed: 0,
  recovered: 0,
  limited: 0,
  resumesAt: null,
  lastAt: at - 600,
};
const sara: AgentCard = { name: 'sara', online: true, state: 'online', mine: true };
const none = () => 0;

describe('entryOf', () => {
  it('puts an agent at work in the working lane, its counts in a quiet line', () => {
    expect(entryOf(sara, { ...idle, running: 1, background: 1, done: 4 }, none, at)).toMatchObject({
      lane: 'working',
      state: { label: 'Working', tone: 'info', live: true },
      detail: '2 chats running · 4 done in 6 h',
      since: 'now',
      waiting: 0,
    });
  });

  it('keeps a quiet agent idle, with when it last moved', () => {
    const e = entryOf(sara, idle, none, at);
    expect(e).toMatchObject({ lane: 'idle', since: '10 min ago', detail: '' });
    expect(e.reason).toBeUndefined();
    expect(entryOf(sara, { ...idle, lastAt: null }, none, at).since).toBe('');
  });

  it('says first what waits on you: its chats and its companions’ messages', () => {
    const e = entryOf(
      { ...sara, companions: [{ name: 'pepper', display: 'Pepper', apps: ['whatsapp'], live: true }] },
      { ...idle, waiting: 1 },
      (c) => (c === 'pepper' ? 3 : 0),
      at,
    );
    expect(e).toMatchObject({
      lane: 'attention',
      reason: { tone: 'warn', text: '1 chat asking you · Pepper: 3 waiting on you' },
      waiting: 4,
    });
    expect(e.companions).toEqual([
      { name: 'pepper', title: 'Pepper', app: 'whatsapp', apps: 'WhatsApp', live: true, waiting: 3, to: '/companions/pepper' },
    ]);
  });

  it('flags failing chats and an offline companion in red', () => {
    const e = entryOf(
      { ...sara, companions: [{ name: 'basil', display: 'Basil', apps: ['slack'], live: false }] },
      { ...idle, failed: 3, recovered: 1 },
      none,
      at,
    );
    expect(e).toMatchObject({
      lane: 'attention',
      state: { label: 'Stuck', tone: 'bad' },
      reason: { tone: 'bad', text: '2 chats failed in the last 6 h · 1 recovered · Basil is offline' },
    });
  });

  it('says why an agent is down, whatever its counts', () => {
    expect(entryOf({ ...sara, online: false, state: 'offline' }, { ...idle, running: 1 }, none, at)).toMatchObject({
      lane: 'attention',
      up: false,
      state: { label: 'Offline', tone: 'bad' },
      reason: { tone: 'bad', text: 'Its container is stopped' },
      detail: '',
      since: '',
    });
    expect(entryOf({ ...sara, state: 'not answering' }, idle, none, at).reason).toEqual({
      tone: 'warn',
      text: 'Its container runs, but the agent isn’t answering',
    });
  });

  it('puts an agent paused for the usage limit in its own lane, saying when it resumes', () => {
    expect(entryOf(sara, { ...idle, limited: 2, resumesAt: at + 3600 }, none, at)).toMatchObject({
      lane: 'paused',
      detail: `2 chats paused · resumes ${timeOfDay(at + 3600)}`,
    });
  });

  it('shows only whether someone else’s agent is up, never its counts', () => {
    const e = entryOf({ ...sara, mine: false }, { ...idle, running: 2, waiting: 1 }, none, at);
    expect(e).toMatchObject({ lane: 'idle', mine: false, state: { label: 'Online', tone: 'ok' }, detail: '', since: '' });
    expect(e.reason).toBeUndefined();
  });

  it('takes an agent the hub does not call yours, a stopped one too, as someone else’s', () => {
    expect(entryOf({ name: 'lab', online: false }, undefined, none, at)).toMatchObject({ mine: false, lane: 'attention' });
  });

  it('calls the host agent by its role', () => {
    expect(entryOf({ ...sara, name: 'host', host: true }, undefined, none, at).title).toBe('Host agent');
  });
});

describe('fleetOf and summaryOf', () => {
  const agents: AgentCard[] = [
    { name: 'basil', online: true, state: 'online', mine: false },
    { name: 'lab', online: false, state: 'offline', mine: true },
    { name: 'pepper', online: true, state: 'online', mine: true },
    sara,
    { name: 'host', online: true, state: 'online', host: true },
  ];
  const now: NowAgent[] = [
    { ...idle, waiting: 2 },
    { ...idle, name: 'pepper', running: 1 },
    { ...idle, name: 'host' },
  ];
  const entries = fleetOf(agents, now, none, at);

  it('sorts by what each asks of you: waiting on you, broken, at work, then the quiet rest, the host first', () => {
    expect(entries.map((e) => `${e.name}:${e.lane}`)).toEqual([
      'sara:attention',
      'lab:attention',
      'pepper:working',
      'host:idle',
      'basil:idle',
    ]);
  });

  it('counts the people’s agents up, what waits on you, and the agents needing a look', () => {
    expect(summaryOf(entries)).toEqual({ online: 3, agents: 4, you: 2, look: 1 });
  });
});
