// A command is a word with "/" or "$" right before it, at the start of a message whose trigger or mention is off; its
// name is letters only, so "$5" and "/workspace/x" are ordinary messages.
export function commandWord(text: string): { name: string; rest: string } | null {
  const found = /^[/$]([a-z]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!found) return null;
  return { name: (found[1] ?? '').toLowerCase(), rest: (found[2] ?? '').trim() };
}
