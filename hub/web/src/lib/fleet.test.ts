import type { AgentCard, NowAgent } from '../api/types';
import { glanceOf, OTHERS_LINE, statsOf, totalsOf } from './fleet';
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

describe('glanceOf', () => {
  it('says what an agent is doing and when it was last active', () => {
    expect(glanceOf(sara, { ...idle, running: 2 }, at)).toMatchObject({
      label: 'Working',
      tone: 'info',
      live: true,
      since: 'Active now',
    });
    expect(glanceOf(sara, { ...idle, waiting: 1 }, at)).toMatchObject({ label: 'Waiting on you', tone: 'warn' });
    expect(glanceOf(sara, idle, at)).toMatchObject({ label: 'Online', tone: 'ok', since: 'Active 10 min ago', notes: [] });
    expect(glanceOf(sara, { ...idle, lastAt: null }, at).since).toBe('No chats yet');
  });

  it('names a usage-limit pause and failing chats as notes, and a pause alone as Paused', () => {
    const paused = glanceOf(sara, { ...idle, limited: 2, resumesAt: at + 3600 }, at);
    expect(paused).toMatchObject({ label: 'Paused', tone: 'idle' });
    expect(paused.notes).toEqual([
      { tone: 'warn', text: `2 chats paused for the usage limit · resumes ${timeOfDay(at + 3600)}` },
    ]);
    const stuck = glanceOf(sara, { ...idle, failed: 3, recovered: 1 }, at);
    expect(stuck).toMatchObject({ label: 'Stuck', tone: 'bad' });
    expect(stuck.notes).toEqual([{ tone: 'bad', text: '2 chats failed in the last 6 h · 1 recovered' }]);
  });

  it('says why an agent is down, whatever its counts', () => {
    expect(glanceOf({ ...sara, online: false, state: 'offline' }, { ...idle, running: 1 }, at)).toMatchObject({
      label: 'Offline',
      tone: 'bad',
      line: 'Its container is stopped.',
      since: '',
    });
    expect(glanceOf({ ...sara, state: 'not answering' }, idle, at)).toMatchObject({ label: 'Not answering', tone: 'warn' });
  });

  it('shows only whether someone else’s agent is up', () => {
    expect(glanceOf({ ...sara, mine: false }, undefined, at)).toMatchObject({ label: 'Online', line: OTHERS_LINE, notes: [] });
  });
});

describe('statsOf', () => {
  it('counts chats working (background ones too), asking, done and still failing', () => {
    expect(
      statsOf({ ...idle, running: 1, background: 2, waiting: 1, done: 4, failed: 3, recovered: 2 }).map((s) => s.value),
    ).toEqual([3, 1, 4, 1]);
  });
});

describe('totalsOf', () => {
  it('adds the fleet up: chats, companions waiting, and who is up', () => {
    const agents: AgentCard[] = [
      { ...sara, companions: [{ name: 'scout', display: 'Scout', apps: [], live: true }] },
      { name: 'lab', online: false, state: 'offline', companions: [{ name: 'basil', display: 'Basil', apps: [], live: false }] },
      { name: 'host', online: true, state: 'online', host: true },
    ];
    const t = totalsOf(agents, [{ ...idle, running: 1, waiting: 1, limited: 2, failed: 1 }], (c) => (c === 'scout' ? 2 : 0));
    expect(t).toEqual({ working: 1, you: 3, paused: 2, stuck: 1, online: 1, agents: 2, live: 1, companions: 2 });
  });
});
