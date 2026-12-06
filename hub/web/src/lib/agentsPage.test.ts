import type { AgentCard, NowAgent, RunNow } from '../api/types';
import { askTitle, chipOf, lineOf, pick, statusOf, summaryOf, upSince, waitingOf } from './agentsPage';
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
};
const sara: AgentCard = { name: 'sara', online: true, state: 'online', mine: true };
const run: RunNow = {
  identifier: 'ENG-42',
  title: 'Rate-limit the public API',
  stage: 'working',
  note: 'Running the tests',
  pr: false,
  ask: null,
  started: (at - 600) * 1000,
};
const plan: RunNow = {
  ...run,
  stage: 'planning',
  ask: { kind: 'plan' as const, text: '1. Add a limiter\n2. Test it', at: at * 1000 },
};

describe('statusOf', () => {
  it('shows someone else’s agent as up or down only, whatever it does', () => {
    const juniper: AgentCard = { name: 'juniper', online: true, state: 'online', mine: false };
    expect(statusOf(juniper, { ...idle, name: 'juniper', running: 3 })).toMatchObject({ label: 'Online' });
    expect(statusOf({ ...juniper, online: false, state: 'not answering' }, undefined).label).toBe('Not answering');
  });

  it('puts what waits on you before work, failures and limits', () => {
    expect(statusOf(sara, { ...idle, waiting: 1, running: 2 }).label).toBe('Needs you');
    expect(statusOf(sara, { ...idle, running: 1, failed: 2 })).toEqual({ label: 'Working', tone: 'info', live: true });
    expect(statusOf(sara, { ...idle, failed: 2, limited: 1 }).label).toBe('Stuck');
    expect(statusOf(sara, { ...idle, limited: 1 }).label).toBe('Paused');
    expect(statusOf(sara, idle).label).toBe('Idle');
  });

  it('counts a Docket ask and a companion’s waiting as needing you', () => {
    expect(statusOf(sara, { ...idle, docket: { runs: [plan], done: [], failed: [] } }).label).toBe('Needs you');
    const pepper = { name: 'pepper', display: 'Pepper', apps: [], live: true, waiting: 2 };
    expect(waitingOf({ ...sara, companions: [pepper] }, { ...idle, waiting: 1 })).toBe(3);
  });
});

describe('lineOf', () => {
  it('says when a down agent last answered, or that its chats wait', () => {
    expect(lineOf({ ...sara, online: false, since: at - 840 }, undefined, at).text).toBe('Last answered 14 min ago');
    expect(lineOf({ ...sara, online: false }, undefined, at).text).toBe('Its chats wait until it’s back');
  });

  it('leads with a Docket ask by its issue, or a question in its own first line', () => {
    expect(lineOf(sara, { ...idle, docket: { runs: [plan], done: [], failed: [] } }, at)).toEqual({
      text: 'Plan to approve: Rate-limit the public API',
      tone: 'warn',
    });
    const question = { ...run, ask: { kind: 'question' as const, text: 'Push to origin?\nIt has 3 commits', at: 0 } };
    expect(askTitle(question)).toBe('Push to origin?');
  });

  it('shows a running issue by its identifier and note, then chats, then what holds it', () => {
    expect(lineOf(sara, { ...idle, running: 2, docket: { runs: [run], done: [], failed: [] } }, at)).toEqual({
      id: 'ENG-42',
      text: 'Running the tests',
    });
    expect(lineOf(sara, { ...idle, running: 2 }, at).text).toBe('2 chats running');
    expect(lineOf(sara, { ...idle, failed: 2, recovered: 1 }, at)).toEqual({
      text: '1 chat failed in the last 6 h',
      tone: 'bad',
    });
    expect(lineOf(sara, { ...idle, limited: 1, resumesAt: at + 600 }, at).text).toBe(`Paused until ${timeOfDay(at + 600)}`);
  });

  it('falls back to what it finished, then to nothing running', () => {
    const done = { identifier: 'ENG-41', title: 'Cache it', at: (at - 7200) * 1000 };
    expect(lineOf(sara, { ...idle, docket: { runs: [], done: [done], failed: [] } }, at)).toEqual({
      before: 'Finished',
      id: 'ENG-41',
      text: '2 h ago',
    });
    expect(lineOf(sara, { ...idle, done: 3 }, at).text).toBe('3 chats done in the last 6 h');
    expect(lineOf(sara, idle, at).text).toBe('Nothing running');
  });
});

describe('chipOf', () => {
  it('says what a companion needs of you, else when it is cut off', () => {
    const basil = { name: 'basil', display: 'Basil', apps: [], live: false };
    expect(chipOf({ ...basil, waiting: 2 })).toEqual({ note: '2 for you', tone: 'warn' });
    expect(chipOf({ ...basil, state: 'disconnected' })).toEqual({ note: 'disconnected', tone: 'bad' });
    expect(chipOf({ ...basil, state: 'live' })).toEqual({ note: '', tone: undefined });
  });
});

describe('summaryOf', () => {
  const lab: AgentCard = { name: 'lab', online: true, state: 'online', mine: true };

  it('says all is well when nothing needs you and everyone is up', () => {
    expect(summaryOf([sara, lab], [idle, { ...idle, name: 'lab' }])).toEqual({ text: 'Everything’s up', tone: 'ok' });
  });

  it('lists what needs you, the one paused agent with its time, and who is down', () => {
    const down: AgentCard = { name: 'juniper', online: false, state: 'not answering' };
    const nows = [
      { ...idle, waiting: 3 },
      { ...idle, name: 'lab', limited: 1, resumesAt: at },
    ];
    expect(summaryOf([sara, lab, down], nows)).toEqual({
      text: `3 need you · lab paused until ${timeOfDay(at)} · 1 not answering`,
      tone: 'warn',
    });
  });

  it('never counts someone else’s waiting, and turns bad for a stuck or offline agent', () => {
    const juniper: AgentCard = { name: 'juniper', online: true, state: 'online', mine: false };
    expect(summaryOf([juniper], [{ ...idle, name: 'juniper', waiting: 4 }]).text).toBe('Everything’s up');
    expect(summaryOf([sara], [{ ...idle, failed: 1 }])).toEqual({ text: '1 stuck', tone: 'bad' });
    expect(summaryOf([{ name: 'basil', online: false, state: 'offline' }], []).tone).toBe('bad');
  });
});

describe('pick', () => {
  const lab: AgentCard = { name: 'lab', online: true, state: 'online', mine: true };
  const host: AgentCard = { name: 'root', online: true, host: true };
  const juniper: AgentCard = { name: 'juniper', online: true, mine: false };

  it('opens the one asked for, never someone else’s', () => {
    expect(pick([sara, lab, juniper], [], 'lab')?.name).toBe('lab');
    expect(pick([sara, juniper], [], 'juniper')?.name).toBe('sara');
  });

  it('opens the one that needs you, then one working, then your first, then the host agent', () => {
    const cards = [sara, lab, host];
    expect(pick(cards, [idle, { ...idle, name: 'lab', waiting: 1 }], null)?.name).toBe('lab');
    expect(pick(cards, [idle, { ...idle, name: 'lab', running: 1 }], null)?.name).toBe('lab');
    expect(pick(cards, [], null)?.name).toBe('sara');
    expect(pick([juniper, host], [], null)?.name).toBe('root');
    expect(pick([juniper], [], null)).toBeUndefined();
  });
});

describe('upSince', () => {
  it('says the time today, the weekday this week, else the date', () => {
    expect(upSince(at - 60, at)).toBe(`since ${timeOfDay(at - 60)}`);
    expect(upSince(at - 3 * 86_400, at)).toMatch(/^since [A-Z][a-z]+day$/);
    expect(upSince(at - 30 * 86_400, at)).toMatch(/^since [A-Z][a-z]{2} \d{1,2}$/);
  });
});
