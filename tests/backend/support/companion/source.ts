// The companion's own source, for the tests that read it: the backend files its entry reaches, named as they were
// when the companion was an app of its own (companion/chat/slack.ts is chat/slack.ts, entry/companion.ts is main.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { importGraph } from '../../../../packages/platform/src/imports.ts';

const REPO = join(import.meta.dir, '..', '..', '..', '..');
const SRC = 'apps/backend/src';
const OWN = 'companion/';
// The channels feature's files for the other targets (its index re-exports them, the companion never calls them).
const OTHER_TARGETS = [
  'client.ts',
  'settings.client.ts',
  'mcp.ts',
  'cli.ts',
  'utils/screens.ts',
  'utils/command.ts',
  'utils/reads.ts',
  'utils/server.ts',
  'utils/setup.ts',
].map((f) => `${SRC}/features/channels/${f}`);

// The names of the companion's source files, sorted.
export function companionFiles(): string[] {
  return importGraph(REPO)
    .reach([`${SRC}/entry/companion.ts`], OTHER_TARGETS)
    .filter((f) => f.startsWith(`${SRC}/`) && f.endsWith('.ts'))
    .map((f) => f.slice(SRC.length + 1))
    .map((n) => (n === 'entry/companion.ts' ? 'main.ts' : n.startsWith(OWN) ? n.slice(OWN.length) : n))
    .sort();
}

// A source file by the name companionFiles gives it.
export function companionSource(name: string): string {
  const shared = ['features/', 'utils/', 'entry/'].some((folder) => name.startsWith(folder));
  const path = name === 'main.ts' ? 'entry/companion.ts' : shared ? name : `${OWN}${name}`;
  return readFileSync(join(REPO, SRC, path), 'utf8');
}
