// The answers the hub sends inside the page (its core/http.ts `page`), by the path each would be asked at: the page
// draws with them instead of asking. Each is used once, while the page opens; every later ask goes to the hub.
const OPENING_MS = 10_000;

const waiting = new Map<string, unknown>();

/** Reads them out of the page; the boot calls it once. */
export function readFirst(): void {
  const sent = document.querySelector('#hub-first');
  if (!sent?.textContent) return;
  for (const [path, answer] of Object.entries(JSON.parse(sent.textContent) as Record<string, unknown>))
    waiting.set(path, answer);
  sent.remove();
}

/** The answer sent for this path, or undefined when there is none (left). */
export function takeFirst(path: string): unknown {
  const answer = waiting.get(path);
  waiting.delete(path);
  return performance.now() < OPENING_MS ? answer : undefined;
}
