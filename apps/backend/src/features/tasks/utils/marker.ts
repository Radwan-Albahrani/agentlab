// A final message that ends in a marker line (NO_REPLY / NO_ACTION) after a real answer.

// The answer without its trailing marker line; the text itself when the marker is missing, not the last non-empty line,
// or all there is (a marker-only final is the silent case, handled by the caller).
export function withoutTrailingMarker(text: string, markers: readonly string[]): string {
  const trimmed = text.trimEnd();
  const start = trimmed.lastIndexOf('\n') + 1;
  const line = new RegExp(`^\\s*\`?(?:${markers.join('|')})(?![A-Za-z0-9_])`);
  if (!line.test(trimmed.slice(start))) return text;
  return trimmed.slice(0, start).trimEnd() || text;
}
