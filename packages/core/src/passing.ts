// A failed run worth carrying on once its cause passes: a busy model (retry) or an expired sign-in (signin), as Claude
// and Codex word them through T3. A usage limit can read alike, so it is judged first.
export type Passing = 'retry' | 'signin';

const RETRY = new RegExp(
  String.raw`at capacity|rate.?limit|too many requests|overloaded|temporarily unavailable|try again later` +
    String.raw`|\b(429|500|502|503|504|529)\b|timed? ?out|connection (dropped|reset|closed|error)|ECONNRESET|EAI_AGAIN`,
  'i',
);
const SIGNIN = new RegExp(
  String.raw`could not authenticate|failed to authenticate|authentication.?failed|cannot be renewed` +
    String.raw`|(claude auth|codex) login|not logged in|invalid api key|oauth token (has )?expired`,
  'i',
);

export const RETRY_WAITS_MS = [30_000, 90_000, 180_000]; // before each automatic "continue"
export const RETRY_CHAIN_MS = 600_000; // a failure this soon after a "continue" counts with the one before

export const RETRY_LATE_MS = 3_600_000; // a failure first noticed later than this is left: someone has seen it by now
export const SETUP_WAITS_MS = [30_000, 120_000, 600_000]; // before each automatic retry of a failed worktree setup

export const OFFLINE_LIMIT_MS = 86_400_000; // how long work cut by a lost internet waits for it before it fails after all
export const OFFLINE_LOOK_MS = 30_000; // between two looks at whether it is back
export const OFFLINE_GIVE_UP_MS = 1_800_000; // a cut chat nobody continued this long after the return is just a failed one

export function passing(error: string): Passing | null {
  if (SIGNIN.test(error)) return 'signin';
  return RETRY.test(error) ? 'retry' : null;
}
