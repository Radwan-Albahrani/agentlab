import { describe, expect, it } from 'vitest';
import { sentence } from './routing';

describe('sentence', () => {
  it('reads each action', () => {
    expect(sentence({ match: {}, action: { do: 'notify', to: 'telegram' } })).toBe('Anything: notices go to Telegram');
    expect(sentence({ match: {}, action: { do: 'notify', to: 'home' } })).toBe('Anything: notices go to home');
    expect(sentence({ match: {}, action: { do: 'approval' } })).toBe('Anything: every post waits for your approval');
    expect(sentence({ match: {}, action: { do: 'post', channel: 'C1' } }, () => '#general')).toBe(
      'Anything: its result is offered to #general, for your preview',
    );
    expect(sentence({ match: {}, action: { do: 'instructions', text: 'Answer in German.' } })).toBe(
      'Anything: run with extra instructions: "Answer in German."',
    );
  });

  it('reads each match part, in order', () => {
    const match = {
      work: ['review' as const, 'post' as const],
      by: 'person' as const,
      came_in_on: 'slack' as const,
      project: '/workspace/app/mobile',
      words: ['ios', 'android'],
    };
    expect(sentence({ match, action: { do: 'approval' } })).toBe(
      'Reviews or posts from the hub from someone else that came in on Slack in app/mobile mentioning "ios" or "android": every post waits for your approval',
    );
  });
});
