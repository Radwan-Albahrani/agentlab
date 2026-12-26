import { describe, expect, test } from 'bun:test';
import { edited, EDITS } from '#t3-frontend/edits.ts';

const EDIT = { file: 'a.ts', imports: 'import x from "x";', puts: [{ at: 'two', before: 'new\n', after: '!' }] };

describe('edits to T3', () => {
  test('are put beside their piece of T3, whatever the lines around it', () => {
    expect(edited('one\ntwo\nthree\n', EDIT)).toBe('import x from "x";\none\nnew\ntwo!\nthree\n');
    expect(edited('other\ntwo\n', EDIT)).toBe('import x from "x";\nother\nnew\ntwo!\n');
  });

  test('fail, naming the piece, when T3 has it no longer or more than once', () => {
    expect(() => edited('one\n', EDIT)).toThrow('a.ts: T3 has this 0 times, not once: two');
    expect(() => edited('two two\n', EDIT)).toThrow('a.ts: T3 has this 2 times, not once: two');
  });

  test("take $ signs as they are, and keep the utility pages' own check", () => {
    const edit = EDITS.find((e) => e.file.endsWith('mainAppLocation.ts'));
    if (!edit) throw new Error('no edit of mainAppLocation.ts');
    const out = edited('pathname.startsWith("/projects/") ||\n    /^\\/(issues)\\/?$/.test(pathname)', edit);
    expect(out).toBe(
      'pathname.startsWith("/projects/") || /^\\/agentlab(\\/|$)/.test(pathname) ||\n    /^\\/(issues)\\/?$/.test(pathname)',
    );
  });
});
