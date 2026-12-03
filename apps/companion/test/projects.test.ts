// Where a new chat starts: work projects only, every route saying why (projects.ts).
import { fresh, setSettings } from './harness.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { T3Database as Database } from '../src/db/fixtures.ts';
import * as projects from '../src/projects.ts';
import { noT3Rows, t3Rows } from './helpers-routing.ts';

const PROJECTS: [string, string, string][] = [
  ['p1', 'Netzero Platform', '/workspace/netzero-platform'],
  ['p2', 'node-api', '/workspace/netzero-platform/apps/node-api'],
  ['p3', 'frontend', '/workspace/netzero-platform/apps/frontend'],
  ['p4', 'leafy companion', '/workspace/companions/leafy'], // the companion's own folder (its NAME)
  ['p5', 'No project', '/workspace'],
];
const THREADS: [string, string, string[]][] = [
  ['p2', 'Report timeout in allocated report', ['netzerosa/platform']],
  ['p2', 'Allocated report slow query', []],
  ['p3', 'Dashboard chart tooltip', []],
  ['p3', 'Dashboard chart legend', []],
  ['p4', 'Merge the leafy template', []],
  ['p4', 'Report the template merge', []],
  // enough chats that a word in a few of them is not "common"
  ...['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo'].map(
    (w): [string, string, string[]] => ['p1', `Chore ${w}`, []],
  ),
];

beforeEach(async () => {
  await fresh();
  projects.useProfiles(null);
});
afterEach(() => {
  projects.useProfiles(null);
  noT3Rows();
});

function t3db(): Database {
  const db = t3Rows();
  const project = db.prepare('insert into projection_projects (project_id, title, workspace_root) values (?, ?, ?)');
  for (const p of PROJECTS) project.run(...p);
  const thread = db.prepare(
    'insert into orchestration_v2_projection_threads (thread_id, project_id, title, created_at, payload_json) values (?, ?, ?, ?, ?)',
  );
  THREADS.forEach(([p, t, rs], n) => {
    thread.run(
      `t${n}`,
      p,
      t,
      `2026-01-01T00:00:${String(n).padStart(2, '0')}Z`,
      JSON.stringify({ pullRequests: rs.map((r) => ({ repository: r })) }),
    );
  });
  db.close();
  setSettings({ default_project: '/workspace/netzero-platform' });
  return db;
}

test('each project has a kind', () => {
  expect(projects.kindOf('node-api', '/workspace/netzero-platform/apps/node-api')).toBe('work');
  expect(projects.kindOf('leafy companion', '/workspace/companions/leafy')).toBe('home');
  expect(projects.kindOf('No project', '/workspace')).toBe('none');
  expect(projects.kindOf('x', '/workspace/')).toBe('none');
});

test("the companion's own name never routes to its own folder", () => {
  t3db();
  const r = projects.route('task', '@Leafy why is the leafy report slow?', 'Leafy: looking');
  expect(r.project).not.toBe('/workspace/companions/leafy');
  // its folder is no work project: naming it, or the folderless one, leads to the default
  expect(projects.route('task', 'the leafy template merge').project).toBe('/workspace/netzero-platform');
  expect(projects.route('task', 'check No project').project).toBe('/workspace/netzero-platform');
});

test('a named project wins and says so', () => {
  t3db();
  expect(projects.route('task', 'Leafy, check the node-api timeout', '', 'general')).toEqual(
    projects.made('/workspace/netzero-platform/apps/node-api', 'named', 'the ask names "node-api"'),
  );
});

test('the channel, thread and topic each route with their reason', () => {
  t3db();
  expect(projects.route('task', 'look at this', '', 'frontend-team').by).toBe('channel');
  expect(projects.route('task', 'look at this', 'Ali: the frontend build broke', 'general').by).toBe('thread');
  const topic = projects.route('task', 'the allocated report is slow again');
  expect([topic.project, topic.by]).toEqual(['/workspace/netzero-platform/apps/node-api', 'topic']);
});

test('nothing named goes to the default work project', () => {
  t3db();
  expect(projects.route('task', 'what do you think?')).toEqual(
    projects.made('/workspace/netzero-platform', 'default', 'nothing named a project'),
  );
  expect(projects.route('errand', 'invoices from node-api').by).toBe('default'); // paperwork is not read for one
});

test('a default set to a companion folder is not used', () => {
  t3db();
  setSettings({ default_project: '/workspace/companions/leafy' });
  expect(projects.route('task', 'hello').project).toBe('/workspace/netzero-platform');
});

test("a review goes to its repository's project or a checkout", () => {
  t3db();
  expect(projects.route('review', '', '', '', 'NetzeroSA/platform')).toEqual(
    projects.made('/workspace/netzero-platform/apps/node-api', 'repo', 'NetzeroSA/platform'),
  );
  const other = projects.route('review', '', '', '', 'someone/else');
  expect([other.project, other.by]).toEqual(['/workspace/netzero-platform', 'checkout']);
});

test('an unreadable T3 still routes to the default', () => {
  projects.useProfiles(() => {
    throw Object.assign(new Error('database is locked'), { name: 'SQLiteError' });
  });
  const r = projects.route('task', 'node-api');
  expect([r.by, r.why]).toEqual(['default', 'T3 unreadable (SQLiteError)']);
});

test('unknown routes and purposes are refused', () => {
  expect(() => projects.made('/workspace/x', 'guess' as never, '')).toThrow();
  expect(() => projects.route('chat' as never)).toThrow();
});

test('by name only, words a thread or a topic shares with another project do not move the ask there', () => {
  t3db();
  const thread = ['task', 'look at this', 'Ali: the frontend build broke', 'general'] as const;
  expect(projects.route(...thread).by).toBe('thread');
  expect(projects.route(...thread, '', true)).toEqual(
    projects.made('/workspace/netzero-platform', 'default', 'nothing named a project'),
  );
  const topic = projects.route('task', 'the allocated report is slow again', '', '', '', true);
  expect(topic.by).toBe('default');
  // a name in the ask, or in the channel, still routes
  expect(projects.route('task', 'check the node-api timeout', '', 'general', '', true).by).toBe('named');
  expect(projects.route('task', 'look at this', '', 'frontend-team', '', true).by).toBe('channel');
});
