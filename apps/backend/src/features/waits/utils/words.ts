// What a stopped chat is told when it is continued.
import { briefs } from '@/features/briefs/index.ts';
import type { Stopped } from './stopped.ts';

// An outage a lost connection's chat went through: when it began, and the helpers it stopped.
export interface Cut {
  fromMs: number;
  helpers: readonly string[];
}

export function wordsFor(why: NonNullable<Stopped['why']>, nowMs: number, cut?: Cut): string {
  if (why === 'offline') return briefs.resumeOffline(cut?.fromMs ?? nowMs, nowMs, cut?.helpers);
  return briefs.resume(why === 'retry' ? 'continue' : why, cut?.helpers);
}
