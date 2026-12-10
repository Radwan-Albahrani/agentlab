import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { check, recorded, report, type Violation } from '#scripts/arch-check.ts';

const roots: string[] = [];

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'arch-check-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const service = (name: string): string =>
  `import { Context } from 'effect';\nexport class ${name} extends Context.Service<${name}, object>()('x/${name}') {}\n`;

const rules = (found: Violation[]): string[] => found.map((v) => `${v.rule} ${v.file}`).toSorted();

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('a tree in the target layout has no violation', () => {
  const r = tree({
    'apps/backend/src/entry/gate.ts':
      "import { Sessions } from '@/features/sessions/index.ts';\nexport { Sessions };\n",
    'apps/backend/src/features/sessions/index.ts': "export { Sessions } from './service.ts';\n",
    'apps/backend/src/features/sessions/service.ts': service('Sessions'),
    'apps/backend/src/features/sessions/repository.ts': service('SessionsRepository'),
    'apps/backend/src/utils/text.ts': 'export const t = 1;\n',
    'apps/agentctl/src/main.ts': 'export {};\n',
    'apps/agentctl/src/features/stacks/service.ts': 'export {};\n',
    'apps/local/src/main.ts': 'export {};\n',
    'apps/web/src/app/main.tsx': 'export {};\n',
    'apps/web/src/features/home/index.ts': 'export {};\n',
    'apps/web/src/shared/x.ts': 'export {};\n',
  });
  expect(check(r)).toEqual([]);
});

test('an app of the old list, and each file loose in its src, are violations', () => {
  const r = tree({
    'apps/hub/src/main.ts': 'export {};\n',
    'apps/hub/src/db/x.ts': 'export {};\n',
    'apps/hub/src/utils/a.ts': 'export {};\n',
    'apps/web/src/main.tsx': 'export {};\n',
    'apps/local/src/build.ts': 'export {};\n',
  });
  expect(rules(check(r))).toEqual([
    'extra-app apps/hub',
    'loose-file apps/hub/src/db/x.ts',
    'loose-file apps/hub/src/main.ts',
    'loose-file apps/local/src/build.ts',
    'loose-file apps/web/src/main.tsx',
  ]);
});

test("a feature's service and repository are Effect services, and it has a service", () => {
  const r = tree({
    'apps/backend/src/features/runs/service.ts': service('Runs'),
    'apps/backend/src/features/runs/repository.ts': 'export class Runs {}\n',
    'apps/backend/src/features/runs/a.service.ts': 'export const x = 1;\n',
    'apps/backend/src/features/boards/utils/names.ts': 'export {};\n',
    'apps/agentctl/src/features/stacks/service.ts': 'export {};\n',
  });
  expect(rules(check(r))).toEqual([
    'no-service apps/backend/src/features/boards',
    'not-effect apps/backend/src/features/runs/a.service.ts',
    'not-effect apps/backend/src/features/runs/repository.ts',
  ]);
});

test('console in backend code is a violation, a comment about it is not', () => {
  const r = tree({
    'apps/backend/src/utils/a.ts': "// never console.log here\nexport const f = () => console.log('x');\n",
    'apps/backend/src/utils/b.ts': "export const ok = 'evlog';\n",
    'apps/agentctl/src/utils/c.ts': "export const f = () => console.log('a cli prints');\n",
    'packages/platform/src/log.ts': 'export const g = () => console.error(1);\n',
  });
  expect(rules(check(r))).toEqual(['console apps/backend/src/utils/a.ts', 'console packages/platform/src/log.ts']);
});

test('code imports through an alias, never a path that climbs out of its folder', () => {
  const r = tree({
    'apps/backend/src/features/sessions/index.ts': 'export {};\n',
    'apps/backend/src/features/sessions/service.ts': service('Sessions'),
    'apps/backend/src/features/sessions/utils/y.ts': "import './z.ts';\nimport '@/utils/x.ts';\n",
    'apps/backend/src/features/sessions/utils/z.ts': "import '../../../utils/x.ts';\nexport {};\n",
    'apps/backend/src/utils/x.ts': 'export {};\n',
    'tests/backend/sessions/unit/a.test.ts':
      "import '../../support/x.ts';\nimport '#tests/backend/support/x.ts';\nmock.module('../../support/y.ts', () => ({}));\n",
    'tests/backend/sessions/unit/b.test.ts': 'const s = "import \'../../support/x.ts\';";\nexport { s };\n',
    'tests/backend/support/x.ts': 'export {};\n',
  });
  expect(rules(check(r))).toEqual([
    'relative-import apps/backend/src/features/sessions/utils/z.ts',
    'relative-import tests/backend/sessions/unit/a.test.ts',
    'relative-import tests/backend/sessions/unit/a.test.ts',
  ]);
});

test('an entry composes only the features its target serves, and a feature is imported only through its index', () => {
  const r = tree({
    'apps/backend/src/entry/gate.ts':
      "import '@/features/sessions/index.ts';\nimport '@/features/runs/index.ts';\nimport '@/features/sessions/service.ts';\n",
    'apps/backend/src/features/sessions/index.ts': 'export {};\n',
    'apps/backend/src/features/sessions/service.ts': service('Sessions'),
    'apps/backend/src/features/runs/index.ts': 'export {};\n',
    'apps/backend/src/features/runs/service.ts': service('Runs'),
    'apps/backend/src/features/runs/uses.ts': "import './utils/x.ts';\nimport '@/features/sessions/utils/y.ts';\n",
    'apps/backend/src/features/runs/utils/x.ts': 'export {};\n',
    'apps/backend/src/features/sessions/utils/y.ts': 'export {};\n',
  });
  expect(rules(check(r))).toEqual([
    'deep-import apps/backend/src/entry/gate.ts',
    'deep-import apps/backend/src/features/runs/uses.ts',
    'entry-import apps/backend/src/entry/gate.ts',
  ]);
});

test("a CLI's main.ts and commands reach another feature's command.ts, and nothing else deep", () => {
  const r = tree({
    'apps/agentctl/src/main.ts': "import '@/features/apply/command.ts';\nimport '@/features/apply/utils/x.ts';\n",
    'apps/agentctl/src/features/apply/command.ts': 'export {};\n',
    'apps/agentctl/src/features/apply/utils/x.ts': 'export {};\n',
    'apps/agentctl/src/features/doctor/command.ts': "import '@/features/apply/command.ts';\n",
    'apps/agentctl/src/features/doctor/utils/y.ts': "import '@/features/apply/command.ts';\n",
  });
  expect(rules(check(r))).toEqual([
    'deep-import apps/agentctl/src/features/doctor/utils/y.ts',
    'deep-import apps/agentctl/src/main.ts',
  ]);
});

test("a target's own folder in a feature is unmerged, and has its own index and service", () => {
  const r = tree({
    'apps/backend/src/entry/agent-tools/channel.ts': "import '@/features/watches/agent-tools/index.ts';\n",
    'apps/backend/src/entry/hub.ts':
      "import '@/features/watches/hub/index.ts';\nimport '@/features/watches/hub/service.ts';\n",
    'apps/backend/src/features/watches/agent-tools/index.ts': 'export {};\n',
    'apps/backend/src/features/watches/agent-tools/service.ts': service('Watches'),
    'apps/backend/src/features/watches/hub/index.ts': 'export {};\n',
    'apps/backend/src/features/watches/hub/service.ts': service('HubWatches'),
  });
  expect(rules(check(r))).toEqual([
    'deep-import apps/backend/src/entry/hub.ts',
    'entry-import apps/backend/src/entry/hub.ts',
    'entry-import apps/backend/src/entry/hub.ts',
    'unmerged apps/backend/src/features/watches/agent-tools',
    'unmerged apps/backend/src/features/watches/hub',
  ]);
});

test('the report groups by app and feature and ends with the rule totals', () => {
  const r = tree({ 'apps/hub/src/features/push/service.ts': 'export {};\n', 'apps/hub/src/main.ts': 'export {};\n' });
  expect(report(check(r))).toBe(
    [
      'apps/hub: 3',
      '  (app): 1',
      '    extra-app: apps/hub: the target apps are web, backend, agentctl, local; its features move into apps/backend',
      '  (src root): 1',
      '    loose-file: apps/hub/src/main.ts: src holds only features/, utils/, entry/',
      '  push: 1',
      '    not-effect: apps/hub/src/features/push/service.ts: declares no Context.Service class',
      '',
      'extra-app: 1',
      'loose-file: 1',
      'not-effect: 1',
    ].join('\n'),
  );
});

test('the recorded count is the file, or 0 when there is none', () => {
  expect(recorded(tree({}))).toBe(0);
  expect(recorded(tree({ 'scripts/arch-check.count': '215\n' }))).toBe(215);
});
