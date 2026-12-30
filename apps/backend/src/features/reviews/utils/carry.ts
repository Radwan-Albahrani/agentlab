// What a review stopped for a newer push had proven, copied into the newer one's folder before its chat starts: the claims
// its QA settled, its claims plan, its code findings and its pictures. A copy carries what it was carried itself, so a
// chain of replacements loses nothing. The agent writes these folders, so no link in them is followed.
import { extname, join } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { IMAGES } from './github-post.ts';

const MAX_TEXT = 1 << 20; // bytes read of each file of text

// Which of the files the newer review's folder now has.
export interface Carried {
  claims: boolean; // replaced-claims.jsonl
  plan: boolean; // replaced-plan.md
  code: boolean; // replaced-code.json
}

// From the outbox folder `from` to `to`, both directly under `outbox`; null when there is nothing to build on.
export function carry(outbox: string, from: string, to: string): Carried | null {
  let src: SafeFolder;
  try {
    src = new SafeFolder(outbox, from);
  } catch {
    return null; // swept
  }
  try {
    const read = (name: string): string => src.read(name, MAX_TEXT)?.trimEnd() ?? '';
    const put = (name: string, text: string): boolean => {
      if (text) writeFileAtomic(join(outbox, to, name), `${text}\n`, { mode: 0o644 });
      return Boolean(text);
    };
    // the hand-over takes code.json away as code-<ns>.json; one still there is newer and sorts after it
    const posted = src.names('.json').findLast((n) => /^code(-\d+)?\.json$/.test(n));
    const carried: Carried = {
      claims: put(
        'replaced-claims.jsonl',
        [read('replaced-claims.jsonl'), read('qa-claims.jsonl')].filter(Boolean).join('\n'),
      ),
      plan: put('replaced-plan.md', read('qa-plan.md') || read('replaced-plan.md')),
      code: put('replaced-code.json', read(posted ?? 'replaced-code.json')),
    };
    if (!carried.claims && !carried.plan && !carried.code) return null;
    for (const name of src.names()) {
      if (IMAGES.has(extname(name).toLowerCase())) src.copyTo(name, join(outbox, to, name));
    }
    return carried;
  } finally {
    src.close();
  }
}
