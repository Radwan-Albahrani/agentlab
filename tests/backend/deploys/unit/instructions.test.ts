// "Instructions for everyone" on the host: kept whole, both copies, a save over a newer text refused.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { revisionOf, sharedFile, sourceFile } from '@agentlab/platform/files/instructions';
import { DeploysApplierService } from '#backend/src/features/deploys/index.ts';
import { fakeHost } from '#tests/backend/support/host/helpers.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function host() {
  const data = mkdtempSync(join(tmpdir(), 'instructions-'));
  dirs.push(data);
  const fake = fakeHost({ data });
  const deploys = DeploysApplierService.make(fake.host);
  const save = (text: string, revision: string) =>
    Effect.runSync(deploys.saveInstructions('admin@example.com', text, revision));
  return { data, save, shared: sharedFile(fake.host.paths.rendered), events: fake.host.events };
}

const AWKWARD =
  '# Rules\r\n"quotes" \'single\' C:\\path\\n\r\n```sh\r\necho ${HOME} {{AGENT_ID}}\r\n```\r\n' +
  '<!-- END agent-environment -->\r\nعربي 中文 🚀\r\n';

describe('saving', () => {
  test('keeps the text whole, with LF endings, where the agents and the backups read it', () => {
    const { data, save, shared } = host();
    const answer = save(AWKWARD, revisionOf(''));
    const kept = AWKWARD.replaceAll('\r\n', '\n');
    expect(answer).toEqual({ saved: true, text: kept, revision: revisionOf(kept) });
    for (const path of [shared, sourceFile(data)]) {
      expect(readFileSync(path, 'utf8')).toBe(kept);
      expect(statSync(path).mode & 0o777).toBe(0o644);
    }
  });

  test('over a newer text is refused and hands it back', () => {
    const { save, shared } = host();
    const first = save('mine', revisionOf(''));
    const second = save('theirs', revisionOf(''));
    expect(second).toMatchObject({ saved: false, text: 'mine', revision: first.revision });
    expect(readFileSync(shared, 'utf8')).toBe('mine');
    expect(save('theirs', second.revision).saved).toBe(true);
  });

  test('of nothing but space removes it, and each change is on the activity log', () => {
    const { save, shared, events } = host();
    const first = save('be kind', revisionOf(''));
    expect(save(' \n\n', first.revision).text).toBe('');
    expect(readFileSync(shared, 'utf8')).toBe('');
    expect(events.list().map((e) => e.title)).toEqual([
      'Instructions for everyone removed',
      'Instructions for everyone changed',
    ]);
  });
});
