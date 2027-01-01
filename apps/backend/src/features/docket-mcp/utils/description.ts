// A description changed in part, so an agent never sends the whole text again for one line.
export interface TextEdit {
  old: string;
  new: string;
}

// The text with each edit made in turn, then `append` as a paragraph of its own; or why an edit can't be made.
export function edited(text: string, edits: readonly TextEdit[], append: string): { text: string } | { why: string } {
  let out = text;
  for (const edit of edits) {
    const at = out.indexOf(edit.old);
    const quoted = `“${edit.old.slice(0, 80)}”`;
    if (at < 0) return { why: `The description has no ${quoted}: get_issue shows it as it is now.` };
    if (out.includes(edit.old, at + 1)) return { why: `${quoted} is in the description more than once: quote more.` };
    out = out.slice(0, at) + edit.new + out.slice(at + edit.old.length);
  }
  return { text: append ? [out.trimEnd(), append].filter(Boolean).join('\n\n') : out };
}
