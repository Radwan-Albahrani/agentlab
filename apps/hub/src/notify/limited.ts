// Whether a usage limit (Claude's 5-hour or weekly, Codex's, an account pool's quota) stopped a run: the hub only needs
// to tell a pause from a failure, never when the limit resets (the agent's resumer does that).
const LIMIT =
  /usage limit|limit reached|hit your (?:[\w-]+ )?limit|\b(?:5|five)-hour limit|weekly limit|limit (?:will )?resets?/i;
const NOTICE = 200; // a longer answer is real work that mentions limits, not the notice itself

type Json = Record<string, unknown>;

// From a T3 `error` turn item: failure.class 'usage_limit', else its words.
export function limitedError(item: unknown): boolean {
  if (typeof item === 'string') {
    try {
      return limitedError(JSON.parse(item));
    } catch {
      return LIMIT.test(item);
    }
  }
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
  const failure = (item as Json)['failure'];
  const f = typeof failure === 'object' && failure !== null ? (failure as Json) : undefined;
  if (f?.['class'] === 'usage_limit') return true;
  const words = [(item as Json)['title'], f?.['message'], (item as Json)['message']].filter(Boolean).map(String);
  return LIMIT.test(words.join(' · '));
}

// A run that stopped: its error item (undefined if none) and what it said, newest last. An account pool's limit reaches
// T3 as the chat's text while its error item has none, so a run's last words count when they are a short notice.
export function limitedRun(error: unknown, said: string[]): boolean {
  if (error !== undefined && error !== '' && limitedError(error)) return true;
  const last = said.at(-1) ?? '';
  return last.length <= NOTICE && LIMIT.test(last);
}
