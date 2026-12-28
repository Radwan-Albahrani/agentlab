import { describe, expect, it } from 'vitest';
import type { KeepaliveProvider } from '@agentlab/core/keepalive';
import { lastPing, nextPing, providerOf, windowLine } from '@/features/models/utils/keepalive';

const NOW = 1_800_000_000_000;
const provider = (over: Partial<KeepaliveProvider> = {}): KeepaliveProvider => ({
  instance: 'codex',
  driver: 'codex',
  account: '',
  model: 'm-1',
  last: null,
  next: null,
  signedIn: true,
  tries: 0,
  runsUntil: null,
  fullUntil: null,
  ...over,
});

describe('a provider’s pings', () => {
  it('names the providers it knows, and any other by its driver', () => {
    expect(providerOf('claudeAgent')).toEqual({ name: 'Claude', brand: 'claude' });
    expect(providerOf('antigravity')).toEqual({ name: 'Antigravity', brand: '' });
  });

  it('says when it never pinged, last pinged, or failed', () => {
    expect(lastPing(provider(), NOW)).toBe('Not pinged yet');
    expect(lastPing(provider({ last: { at: NOW - 12 * 60_000, ok: true, reason: null } }), NOW)).toBe(
      'Last ping 12 min ago',
    );
    expect(lastPing(provider({ last: { at: NOW - 3_600_000, ok: false, reason: 'no answer\nmore' } }), NOW)).toBe(
      'Last ping failed 1 h ago: no answer',
    );
  });

  it('says when the next ping runs, now when it is due, nothing when none is scheduled', () => {
    expect(nextPing(provider(), NOW)).toBe('');
    expect(nextPing(provider({ next: NOW - 5000 }), NOW)).toBe('Next ping now');
    expect(nextPing(provider({ next: NOW + 4.8 * 3_600_000 }), NOW)).toBe('Next ping in 4 h 48 min');
  });

  it('says where a window stands: out of usage first, then running, then its pings', () => {
    const line = (over: Partial<KeepaliveProvider>) => windowLine(provider(over), NOW).replaceAll('\u00A0', ' ');
    const ahead = NOW + 3 * 86_400_000;
    expect(line({ runsUntil: NOW + 1000, fullUntil: ahead })).toMatch(/^Out of usage until [A-Z]/);
    expect(line({ runsUntil: NOW + 3_600_000 })).toMatch(/^Window runs until \d/);
    expect(line({ next: NOW })).toBe('Not pinged yet · Next ping now');
    expect(line({ signedIn: false, next: ahead })).toBe('Signed out, so no ping');
  });
});
