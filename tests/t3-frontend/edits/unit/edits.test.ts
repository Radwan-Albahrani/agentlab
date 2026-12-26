import { describe, expect, test } from 'bun:test';
import { T3_PUBLISH_ORGANIZATION } from '#packages/core/src/t3-connect-rules.ts';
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

  test('say why T3 Connect is locked under the organization the policy file names', () => {
    const edit = EDITS.find((e) => e.file.endsWith('SavedEnvironmentRows.tsx'));
    if (!edit) throw new Error('no edit of SavedEnvironmentRows.tsx');
    const out = edited(
      [
        'const tunnelNeedsConfigure = a;',
        '  (tunnelNeedsConfigure\n                    ? "locked" : b)',
        '(publishNeedsConfigure ? "locked" : c)',
      ].join('\n'),
      edit,
    );
    expect(out).toContain(`?.organization === "${T3_PUBLISH_ORGANIZATION}";`);
    expect(out).toContain('? agentlabRemoteOff ? "Managed by agentlab: remote access is off." : "locked"');
    expect(out).toContain('(publishNeedsConfigure ? agentlabRemoteOff ? "Set this up on');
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
