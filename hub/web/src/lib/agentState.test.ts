import type { NowAgent } from '../api/types';
import { agentState } from './agentState';
import { timeOfDay } from './format';

const idle: NowAgent = {
  name: 'netzero',
  chat: '',
  running: 0,
  background: 0,
  waiting: 0,
  done: 0,
  failed: 0,
  limited: 0,
  resumesAt: null,
};
const at = Date.now() / 1000 + 1800;

describe('agentState', () => {
  it('reads chats a usage limit paused as waiting on someone, with when they resume', () => {
    expect(agentState({ ...idle, limited: 3, resumesAt: at })).toEqual({
      state: 'someone',
      step: `3 chats paused for the usage limit · resumes ${timeOfDay(at)}`,
    });
    expect(agentState({ ...idle, limited: 1 }).step).toBe('1 chat paused for the usage limit · resumes when the limit resets');
  });

  it('is stuck only for real failures, and says what is paused beside them', () => {
    expect(agentState({ ...idle, failed: 2 })).toEqual({ state: 'stuck', step: '2 chats failed in the last 6 h' });
    expect(agentState({ ...idle, failed: 1, limited: 2 }).step).toBe(
      '1 chat failed in the last 6 h · 2 chats paused for the usage limit · resumes when the limit resets',
    );
  });

  it('working and waiting on you come first', () => {
    expect(agentState({ ...idle, running: 1, limited: 2 }).state).toBe('working');
    expect(agentState({ ...idle, waiting: 1, limited: 2 }).state).toBe('you');
  });
});
