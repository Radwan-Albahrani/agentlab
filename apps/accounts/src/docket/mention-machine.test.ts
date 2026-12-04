import { describe, expect, test } from 'bun:test';
import {
  freshMention,
  MENTION_STATES,
  mentionMachine,
  mentionState,
  moveMention,
  reportOf,
  restoreMention,
  type MentionEvent,
} from './mention-machine.ts';

function run(events: MentionEvent[]) {
  return events.reduce(moveMention, freshMention());
}

const CHAT: MentionEvent = { type: 'chat', thread: 't1', at: 100 };

describe('the mention run machine', () => {
  test('it knows every state it keeps', () => {
    expect(new Set(Object.keys(mentionMachine.config.states ?? {}))).toEqual(new Set(MENTION_STATES));
  });

  test('a chat, its reply, posted: answered', () => {
    const started = run([CHAT]);
    expect([mentionState(started), started.context.thread, started.context.started]).toEqual(['started', 't1', 100]);
    expect(reportOf(started)).toEqual({ state: 'started' });
    const replied = moveMention(started, { type: 'replied', reply: 'hi' });
    expect([mentionState(replied), replied.context.reply, reportOf(replied)]).toEqual(['replied', 'hi', null]);
    const answered = moveMention(replied, { type: 'posted' });
    expect([mentionState(answered), answered.status, reportOf(answered)]).toEqual([
      'answered',
      'done',
      { state: 'answered' },
    ]);
  });

  test('a silent chat is reminded once, then fails; a reply after the reminder still counts', () => {
    expect(mentionState(run([CHAT, { type: 'ended_silent' }]))).toBe('reminded');
    const failed = run([CHAT, { type: 'ended_silent' }, { type: 'ended_silent' }]);
    expect(reportOf(failed)).toEqual({ state: 'failed', reason: 'the chat ended without an answer' });
    expect(mentionState(run([CHAT, { type: 'ended_silent' }, { type: 'replied', reply: 'late' }]))).toBe('replied');
  });

  test('an overdue chat is stopped: failed, or stuck when T3 would not stop it', () => {
    for (const before of [[CHAT], [CHAT, { type: 'ended_silent' }]] as MentionEvent[][]) {
      expect(mentionState(run([...before, { type: 'overdue' }]))).toBe('overdue');
    }
    const failed = run([CHAT, { type: 'overdue' }, { type: 'chat_stopped' }]);
    expect(reportOf(failed)).toEqual({ state: 'failed', reason: 'it took over an hour' });
    const stuck = run([CHAT, { type: 'overdue' }, { type: 'chat_unstopped', why: 'T3 is down' }]);
    expect([mentionState(stuck), stuck.status]).toEqual(['stuck', 'done']);
    expect(reportOf(stuck)).toEqual({
      state: 'failed',
      reason: 'it took over an hour, and its T3 chat could not be stopped (T3 is down): stop it in T3',
    });
  });

  test('no chat, or a reply Docket refused, fails with why', () => {
    expect(reportOf(run([{ type: 'fail', why: 'no T3' }]))).toEqual({ state: 'failed', reason: 'no T3' });
    const refused = run([CHAT, { type: 'replied', reply: 'x' }, { type: 'fail', why: 'archived' }]);
    expect(reportOf(refused)).toEqual({ state: 'failed', reason: 'archived' });
  });

  test('a move its state does not take throws; an over run takes nothing', () => {
    expect(() => moveMention(freshMention(), { type: 'posted' })).toThrow(
      'a mention run dispatched cannot take posted',
    );
    expect(() => run([CHAT, { type: 'fail', why: 'x' }])).toThrow('cannot take fail');
    expect(() => run([CHAT, { type: 'overdue' }, { type: 'replied', reply: 'x' }])).toThrow('cannot take replied');
    const events: MentionEvent[] = [
      CHAT,
      { type: 'ended_silent' },
      { type: 'replied', reply: 'x' },
      { type: 'overdue' },
      { type: 'chat_stopped' },
      { type: 'chat_unstopped', why: 'x' },
      { type: 'posted' },
      { type: 'fail', why: 'x' },
    ];
    for (const over of ['answered', 'failed', 'stuck'] as const) {
      const snap = restoreMention(over, { thread: 't1', started: 1, reply: '', why: '' });
      expect(events.some((e) => snap.can(e))).toBe(false);
    }
  });
});
