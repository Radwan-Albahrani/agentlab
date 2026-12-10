// When each provider's usage window is pinged. A provider's facts are data here, never a branch in the code that
// schedules or pings: a new provider with a rolling window is one more row, and one not listed gets the defaults.

export interface Rolling {
  flow: string | undefined; // its sign-in (the sign-ins feature's flow); undefined: T3 listing its models is the sign-in
  label: string; // its window in the account pool's usage data
  windowS: number; // how long a window runs when its reset isn't known
}

const FIVE_HOURS = 5 * 3600;

export const DEFAULT_ROLLING: Rolling = { flow: undefined, label: '5 hours', windowS: FIVE_HOURS };

// by T3's driver name
export const ROLLING: Record<string, Rolling> = {
  claudeAgent: { flow: 'claude', label: '5 hours', windowS: FIVE_HOURS },
  codex: { flow: 'codex', label: '5 hours', windowS: FIVE_HOURS },
};

export const rollingOf = (driver: string): Rolling => ROLLING[driver] ?? DEFAULT_ROLLING;

export const AFTER_RESET_S = 90; // a ping lands this long after a window resets, so the new window is the one it starts
export const BACKOFF_S = 5 * 60; // the first retry of a failed ping; each next one waits twice as long
export const BACKOFF_MAX_S = 3600;
export const SIGNED_OUT_LOOK_S = 30 * 60; // a provider that isn't signed in is looked at again this often

// The one short prompt: the smallest answer the provider can give.
export const PING_PROMPT = 'Reply with the single word: ok';

// When the next ping runs (epoch s): just after the window's reset when that is known and still ahead, else a window's
// length from now.
export function nextPing(now: number, resetAt: number | null, windowS: number): number {
  return resetAt !== null && resetAt > now ? resetAt + AFTER_RESET_S : now + windowS;
}

// How long after the `tries`-th failure in a row the ping tries again.
export const backoffS = (tries: number): number => Math.min(BACKOFF_S * 2 ** Math.max(tries - 1, 0), BACKOFF_MAX_S);
