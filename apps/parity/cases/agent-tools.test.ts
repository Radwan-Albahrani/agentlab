// The agent image's commands, asked of the Python and the TS build on the same inputs: `agent-t3` on T3 databases
// with T3's own tables and random chats, runs and turn items (the host, the updater, the bridge and the resumer read
// these answers), the usage-limit reader on notices in two time zones, and agent-config's Codex config and notes.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import expected from '../expected-diffs/agent-tools.ts';
import { describeParity, parity, PYTHON, REPO, runCommand, WORKSPACE, workdir } from '../src/index.ts';

const p = parity('agent-tools', expected);
const IMAGE = join(REPO, 'image');
const TOOLS = join(WORKSPACE, 'apps', 'agent-tools', 'src');
const QUESTIONS = ['busy', 'inflight', 'worktrees', 'limited'] as const;

// T3's tables as T3 creates them (statev2.sqlite), with every column NOT NULL that T3 declares so.
const T3_TABLES = `
CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
  title TEXT NOT NULL, default_provider TEXT NOT NULL, runtime_mode TEXT NOT NULL, interaction_mode TEXT NOT NULL,
  active_provider_thread_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  deleted_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT, fork_run_ids_json TEXT);
CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT, status TEXT NOT NULL,
  requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
  run_id TEXT, node_id TEXT, provider_thread_id TEXT, provider_turn_id TEXT, parent_item_id TEXT,
  ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL, inline_work_output INTEGER NOT NULL DEFAULT 0);
CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
  run_id TEXT, role TEXT, streaming INTEGER, created_at TEXT, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL, kind TEXT, status TEXT, created_at TEXT, payload_json TEXT NOT NULL);
CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT);
`;

const STATUSES = [
  'running',
  'queued',
  'waiting',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'rolled_back',
  'odd',
];
const WORDS = [
  "You've hit your 5-hour limit · resets in 1h 5m",
  'Claude AI usage limit reached|1796003600',
  'API Error: all 2 accounts are at their quota or rate limit. Quota resets in 2h 37m.',
  'Your weekly limit resets at 5pm (Europe/Berlin)',
  'Usage limit reached. Try again at 3:15 AM',
  'limit reached, resets Dec 4, 2026 at 9am UTC',
  'limit resets Jan 2 at 10:30',
  'Done: the map is merged.',
  `usage limit ${'x'.repeat(250)}`,
  'You hit your limit. It resets 5',
  'weekly limit · available again at 14:00 GMT',
  'limit reached until 11 p.m.',
  'Hit your org-monthly limit, try again in 3 days and 4 hours',
  '',
];
const ERRORS = [
  { failure: { class: 'usage_limit', message: 'Claude API rate limit reached. Try again later.', resetAt: null } },
  { failure: { class: 'usage_limit', message: 'x', resetAt: '2026-12-04T10:00:00Z' } },
  { failure: { class: 'usage_limit', message: 'limit resets in 45m', resetAt: null } },
  { failure: { class: 'provider_error', message: 'overloaded' } },
  { title: 'Usage limit reached', message: 'resets at 4pm' },
  { title: 'Crash', failure: { message: 'weekly limit hit, resets Dec 9 at 1:00 am' } },
  { message: 'socket closed' },
];

// A small seeded generator, so a failing database can be made again.
function random(seed: number): () => number {
  let s = seed + 0x9e3779b9;
  return () => {
    s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) ^ Math.imul(s ^ (s >>> 13), 0x297a2d39);
    return ((s ^= s >>> 16) >>> 0) / 4294967296;
  };
}

// Whole hours plus half of one back from now: no time sits near the 24 h or 7 day edge the two sides read it at.
function hoursAgo(r: () => number, now: number): string {
  return new Date((now - (Math.floor(r() * 9 * 24) + 0.5) * 3600) * 1000).toISOString();
}

interface Insert {
  sql: string;
  values: (string | number | null)[];
}

// Random chats, runs and turn items as T3 stores them -> the inserts and the chat ids.
function t3Rows(seed: number): { inserts: Insert[]; threads: string[] } {
  const r = random(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(r() * list.length)] as T;
  const now = Date.now() / 1000;
  const inserts: Insert[] = [];
  const threads = Array.from({ length: 1 + Math.floor(r() * 12) }, (_, i) => `t${i}`);
  const at = new Date(now * 1000).toISOString();
  threads.forEach((thread, i) => {
    const payload: Record<string, unknown> = {};
    if (r() < 0.85) payload['worktreePath'] = `/w/${pick(['a', 'b', 'c', 'd', 'e'])}`;
    for (const key of ['settledAt', 'unsettledAt', 'archivedAt', 'deletedAt', 'updatedAt'])
      if (r() < 0.3) payload[key] = hoursAgo(r, now);
    if (i && r() < 0.4) {
      const parent = pick(threads.slice(0, i));
      if (r() < 0.5) payload['lineage'] = { parentThreadId: parent };
      else payload['parentThreadId'] = parent;
    }
    inserts.push({
      sql: `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider,
        runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json)
        VALUES (?, 'p', ?, 'claude', 'x', 'x', ?, ?, ?, ?)`,
      values: [thread, pick(['', `Chat ${i}`]), at, at, r() < 0.1 ? hoursAgo(r, now) : null, JSON.stringify(payload)],
    });
  });
  let n = 0;
  for (const thread of threads) {
    for (let k = Math.floor(r() * 4); k > 0; k--) {
      n += 1;
      const run = `r${n}`;
      inserts.push({
        sql: `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at,
          completed_at, payload_json) VALUES (?, ?, ?, 'claude', ?, ?, ?, '{}')`,
        values: [run, thread, n, pick(STATUSES), at, r() < 0.7 ? hoursAgo(r, now) : null],
      });
      for (let j = Math.floor(r() * 3); j > 0; j--) {
        const said = r() < 0.5;
        const payload = said ? { runId: run, text: pick(WORDS) } : { runId: run, ...pick(ERRORS) };
        inserts.push({
          sql: `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type,
            status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?)`,
          values: [
            `${run}-${j}`,
            thread,
            run,
            n * 10 + j,
            said ? 'assistant_message' : 'error',
            at,
            JSON.stringify(payload),
          ],
        });
      }
    }
  }
  return { inserts, threads };
}

// The database written by Python's own sqlite3, as T3 would have it on disk.
async function t3Database(path: string, seed: number): Promise<string[]> {
  const { inserts, threads } = t3Rows(seed);
  const code = `import json, sqlite3, sys
d = json.load(sys.stdin)
db = sqlite3.connect(d['path'])
db.executescript(d['tables'])
for i in d['inserts']:
    db.execute(i['sql'], i['values'])
db.commit()
db.close()`;
  const input = JSON.stringify({ path, tables: T3_TABLES, inserts });
  const made = await runCommand({ cmd: [PYTHON, '-c', code], stdin: input });
  expect(made.exit).toBe(0);
  return threads;
}

function pythonT3(home: string, args: string[]): Promise<{ exit: number; json: unknown }> {
  return runCommand({ cmd: [PYTHON, join(IMAGE, 'agent-t3'), ...args], env: { HOME: home, PYTHONPATH: IMAGE } });
}

function tsT3(home: string, args: string[]): Promise<{ exit: number; json: unknown }> {
  return runCommand({ cmd: [process.execPath, join(TOOLS, 'bin', 'agent-t3.ts'), ...args], env: { HOME: home } });
}

// Lists in a fixed order and times to the millisecond (Python prints 1.0 where JSON from TS says 1).
function normal(value: unknown): unknown {
  const rounded = JSON.parse(
    JSON.stringify(value, (_k, v: unknown) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v)),
  ) as unknown;
  if (!Array.isArray(rounded)) return rounded;
  return rounded.toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

let w: ReturnType<typeof workdir>;
beforeAll(() => {
  w = workdir('parity-agent-tools-');
});
afterAll(() => {
  w.remove();
  p.finish();
});

describeParity('agent-tools', () => {
  test('agent-t3 answers every question the same on random T3 databases', async () => {
    for (let seed = 0; seed < 16; seed++) {
      const home = join(w.dir, `home${seed}`);
      mkdirSync(join(home, '.t3', 'userdata'), { recursive: true });
      const threads = await t3Database(join(home, '.t3', 'userdata', 'statev2.sqlite'), seed);
      for (const args of [...QUESTIONS.map((q) => [q]), ...threads.slice(0, 2).map((t) => ['worktrees-of', t])]) {
        const [py, ts] = await Promise.all([pythonT3(home, args), tsT3(home, args)]);
        p.same(
          `seed ${seed}: ${args.join(' ')}`,
          { exit: py.exit, out: normal(py.json) },
          { exit: ts.exit, out: normal(ts.json) },
        );
      }
    }
  }, 300_000);

  test('agent-t3 without a database, with a broken one, or asked wrongly exits the same', async () => {
    const empty = join(w.dir, 'empty');
    mkdirSync(empty);
    for (const q of QUESTIONS) {
      const [py, ts] = await Promise.all([pythonT3(empty, [q]), tsT3(empty, [q])]);
      p.same(`no database: ${q}`, { exit: py.exit, out: py.json }, { exit: ts.exit, out: ts.json });
    }
    const broken = join(w.dir, 'broken');
    mkdirSync(join(broken, '.t3', 'userdata'), { recursive: true });
    writeFileSync(join(broken, '.t3', 'userdata', 'statev2.sqlite'), 'not a database');
    for (const args of [['busy'], ['what'], ['worktrees-of'], ['busy', 'x']]) {
      const [py, ts] = await Promise.all([pythonT3(broken, args), tsT3(broken, args)]);
      p.same(`broken: ${args.join(' ')}`, { exit: py.exit, out: py.json }, { exit: ts.exit, out: ts.json });
    }
  }, 60_000);

  test('usage limits and their reset times read the same, in two time zones', async () => {
    const texts = [...WORDS, ...ERRORS.map((e) => JSON.stringify(e))];
    const nows = [1796000000, 1796040000, 1798700000];
    const runs = Array.from({ length: 120 }, (_, i) => {
      const r = random(1000 + i);
      const said = Array.from({ length: Math.floor(r() * 3) }, () => WORDS[Math.floor(r() * WORDS.length)] ?? '');
      return { error: r() < 0.5 ? JSON.stringify(ERRORS[Math.floor(r() * ERRORS.length)]) : '', said, at: 1796000000 };
    });
    const input = JSON.stringify({ texts, nows, runs });
    const pyCode = `import json, sys, limits
d = json.load(sys.stdin)
print(json.dumps({'texts': [[list(limits.parse(t, n)), list(limits.from_error(t, n)), limits.resets_at(t, n)] for t in d['texts'] for n in d['nows']],
  'runs': [list(limits.from_run(r['error'], r['said'], r['at'])) for r in d['runs']]}))`;
    const tsCode = `import { fromError, fromRun, parse, resetsAt } from ${JSON.stringify(join(WORKSPACE, 'packages', 't3db', 'src', 'limits.ts'))};
const d = JSON.parse(await Bun.stdin.text());
console.log(JSON.stringify({ texts: d.texts.flatMap((t) => d.nows.map((n) => [parse(t, n), fromError(t, n), resetsAt(t, n)])),
  runs: d.runs.map((r) => fromRun(r.error, r.said, r.at)) }));`;
    const script = join(w.dir, 'limits-ts.ts');
    writeFileSync(script, tsCode);
    for (const tz of ['UTC', 'America/New_York']) {
      const [py, ts] = await Promise.all([
        runCommand({ cmd: [PYTHON, '-c', pyCode], env: { PYTHONPATH: IMAGE, TZ: tz }, stdin: input }),
        runCommand({ cmd: [process.execPath, script], env: { TZ: tz }, stdin: input }),
      ]);
      expect(py.exit).toBe(0);
      p.same(`limits in ${tz}`, JSON.parse(JSON.stringify(py.json)), ts.json);
    }
  }, 60_000);

  test("agent-config's Codex config and notes come out the same, and the TS run leaves Python's as it is", async () => {
    const codex = [
      '',
      'model = "o3"\n\n[mcp_servers.linear]\nurl = "https://x"\n',
      '# BEGIN agent-builtin (old)\n[mcp_servers.playwright]\ncommand = "x"\n# END agent-builtin\nmodel = "o3"\n',
      'cli_auth_credentials_store = "keyring"\n[mcp_servers.playwright]\ncommand = "old"\nargs = []\n\n[other]\na = 1\n',
    ];
    const files = [
      null,
      'mine\r\nmore\r\n',
      '# top\n<!-- BEGIN agent-environment (old) -->\nstale\n<!-- END agent-environment -->\ntail\n',
      'Your environment (agent: x)\n',
      'half <!-- BEGIN agent-environment -->\nno end\n',
    ];
    const instructions = join(w.dir, 'instructions.md');
    writeFileSync(
      instructions,
      'Hi {{AGENT_ID}}\n<!-- android -->Android\n<!-- /android -->\n<!-- companions -->With {{COMPANIONS}}\n<!-- /companions -->\nend\n',
    );
    const homes = files.map((existing, i) => {
      const pair = ['py', 'ts'].map((side) => {
        const home = join(w.dir, `notes-${i}-${side}`);
        for (const rel of ['.claude/CLAUDE.md', '.codex/AGENTS.md']) {
          mkdirSync(join(home, rel, '..'), { recursive: true });
          if (existing !== null) writeFileSync(join(home, rel), existing);
        }
        mkdirSync(join(home, '.config', 'agent'), { recursive: true });
        writeFileSync(join(home, '.config', 'agent', 'notes.md'), 'my rules\n');
        return home;
      });
      return pair as [string, string];
    });
    const pyCode = `import importlib.machinery, importlib.util, json, sys
l = importlib.machinery.SourceFileLoader('agent_config', ${JSON.stringify(join(IMAGE, 'agent-config'))})
m = importlib.util.module_from_spec(importlib.util.spec_from_loader(l.name, l)); l.exec_module(m)
d = json.load(sys.stdin); m.INSTRUCTIONS = d['instructions']
for home in d['homes']:
    m.write_notes('agent-x', home, android=True, companions=('leafy',))
    m.write_notes('agent-x', home, android=True, companions=('leafy',))
print(json.dumps([m.codex_with_browser(t, '/usr/local/bin/browser-mcp-lazy') for t in d['codex']]))`;
    const py = await runCommand({
      cmd: [PYTHON, '-c', pyCode],
      stdin: JSON.stringify({ instructions, homes: homes.map((h) => h[0]), codex }),
    });
    expect(py.exit).toBe(0);
    const opts = { android: true, companions: ['leafy'], instructions };
    const { codexWithBrowser, writeNotes } = (await import(join(TOOLS, 'agent-config.ts'))) as {
      codexWithBrowser: (config: string, command: string) => string;
      writeNotes: (agent: string, home: string, options: typeof opts) => void;
    };
    p.same(
      'codex',
      py.json,
      codex.map((t) => codexWithBrowser(t, '/usr/local/bin/browser-mcp-lazy')),
    );
    const read = (home: string): Record<string, string> =>
      Object.fromEntries(
        ['.claude/CLAUDE.md', '.codex/AGENTS.md', '.config/agent/environment.md'].map((rel) => [
          rel,
          readFileSync(join(home, rel), 'utf8').replaceAll(home, '<home>'),
        ]),
      );
    homes.forEach(([pyHome, tsHome], i) => {
      writeNotes('agent-x', tsHome, opts);
      writeNotes('agent-x', tsHome, opts);
      p.same(`notes ${i}`, read(pyHome), read(tsHome));
      const before = read(pyHome);
      writeNotes('agent-x', pyHome, opts); // the first TS start on what the Python left
      p.same(`notes ${i} after the switch`, before, read(pyHome));
    });
  }, 60_000);
});
