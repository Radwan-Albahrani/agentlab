// T3's leftover copies of Claude chats: which session files the cleanup removes, over made-up homes.
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { CleanupCopiesService } from '#backend/src/features/cleanup/copies.service.ts';
import type { CleanupProcs } from '#backend/src/features/cleanup/procs.service.ts';
import { COPY_TITLE, PROJECTS } from '#backend/src/features/cleanup/utils/copies.ts';
import type { Proc } from '#backend/src/features/cleanup/utils/procs.ts';
import {
  accountsAnswer,
  chatCleanup,
  EVERY_CHAT_CLEANUP,
  fakeHost,
  switchedOn,
  write,
} from '#tests/backend/support/host/helpers.ts';

const NOW = Date.now();
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [CHAT, COPY] = [id(1), id(2)];
const NOTE =
  "This conversation is a copy. This background work belongs to the original conversation, and its result goes there. Don't wait for it here.";

type Row = Record<string, unknown>;

const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true });
});

const user = (uuid: string, content: unknown, more: Row = {}): Row => ({
  type: 'user',
  uuid,
  message: { role: 'user', content },
  ...more,
});
const answer = (uuid: string, text: string, more: Row = {}): Row => ({
  type: 'assistant',
  uuid,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
  ...more,
});

const SAID: Row[] = [
  user('u1', 'Fix the export'),
  answer('a1', 'Fixed.'),
  { type: 'system', uuid: 's1', subtype: 'turn_duration' },
  user('u2', [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(5000) }]),
];

// `rows` as T3's fork of `from` holds them: new ids, each naming the row it came from.
const forked = (rows: Row[], from = CHAT): Row[] =>
  rows.map((r) => ({
    ...r,
    uuid: `copy-${String(r['uuid'])}`,
    forkedFrom: { sessionId: from, messageUuid: r['uuid'] },
  }));

const title = (session: string, customTitle = COPY_TITLE): Row => ({
  type: 'custom-title',
  customTitle,
  sessionId: session,
});

// What the compaction itself adds to a fork: Claude Code's note, the command, the summary and its bookkeeping.
const compacted = (session = COPY): Row[] => [
  title(session),
  { type: 'queue-operation', operation: 'enqueue', content: `<task-notification><note>${NOTE}</note>` },
  answer('n1', 'No response requested.'),
  user('n2', `<task-notification>\n<note>${NOTE}</note>\n</task-notification>`),
  { type: 'queue-operation', operation: 'enqueue', content: '/compact' },
  { type: 'system', uuid: 'n3', subtype: 'compact_boundary' },
  user('n4', 'This session is being continued', { isCompactSummary: true }),
  user('n5', '<command-name>/compact</command-name>'),
  user('n6', '<local-command-stdout>Compacted </local-command-stdout>'),
  { type: 'attachment', uuid: 'n7', attachment: { type: 'compact_file_reference' } },
  title(session),
  { type: 'cost-state', sessionId: session },
];

type Files = Record<string, Row[]>;

// An agent's folder with one project's session files, last written `hours` ago.
function homeOf(files: Files, hours = 2): { root: string; at: (name: string) => string } {
  const root = mkdtempSync(join(tmpdir(), 'copies-'));
  homes.push(root);
  const at = (name: string): string => join(root, PROJECTS, '-workspace-app', name);
  for (const [session, rows] of Object.entries(files)) {
    write(at(`${session}.jsonl`), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
    const when = (NOW - hours * HOUR_MS) / SECOND_MS;
    utimesSync(at(`${session}.jsonl`), when, when);
  }
  return { root, at };
}

const procsOf = (argvs: string[][]): CleanupProcs => ({
  readProcs: () => Effect.succeed(argvs.map((argv) => ({ argv }) as Proc)),
  inContainer: () => Effect.succeed(argvs.map((argv) => ({ argv }) as Proc)),
  sweep: () => Effect.succeed([]),
});

interface Using {
  sessions?: (string[] | undefined)[]; // what T3 says each time it is asked, the last one from then on
  argvs?: string[][];
  dry?: boolean;
}

function sweep(root: string, { sessions = [[CHAT]], argvs = [['t3', 'serve']], dry = false }: Using = {}) {
  const procs = procsOf(argvs);
  let asked = 0;
  const place = {
    root,
    agent: 'sara',
    sessions: Effect.sync(() => {
      const said = sessions[Math.min(asked++, sessions.length - 1)];
      return said && new Set(said);
    }),
    running: procs.readProcs(1),
  };
  return Effect.runPromise(CleanupCopiesService.make(fakeHost().host, procs).sweep(place, dry, NOW));
}

const brief = (items: CleanupItem[]): [string, string][] => items.map((i) => [i.name, i.outcome]);
const GONE: [string, string][] = [['1 copy of chats made to compact them', 'cleaned']];
const KEPT: [string, string][] = [['1 copy of chats made to compact them', 'skipped']];

describe('a leftover copy', () => {
  test('goes with its session folder once the original chat holds everything in it; the chat stays', async () => {
    const { root, at } = homeOf({ [CHAT]: [...SAID, answer('a2', 'More')], [COPY]: [...forked(SAID), ...compacted()] });
    write(at(`${COPY}/subagents/model-calls/calls.jsonl.record`), '{}');
    const items = await sweep(root);
    expect(brief(items)).toEqual(GONE);
    expect(items[0]?.bytes).toBeGreaterThan(5000);
    expect([existsSync(at(`${COPY}.jsonl`)), existsSync(at(COPY)), existsSync(at(`${CHAT}.jsonl`))]).toEqual([
      false,
      false,
      true,
    ]);
  });

  test('is only counted by a dry run', async () => {
    const { root, at } = homeOf({ [CHAT]: SAID, [COPY]: [...forked(SAID), ...compacted()] });
    expect(brief(await sweep(root, { dry: true }))).toEqual(KEPT);
    expect(existsSync(at(`${COPY}.jsonl`))).toBe(true);
  });

  const kept: [string, Files][] = [
    ['has an answer of its own', { [CHAT]: SAID, [COPY]: [...forked(SAID), ...compacted(), answer('a9', 'New work')] }],
    ['has a prompt of its own', { [CHAT]: SAID, [COPY]: [...forked(SAID), ...compacted(), user('u9', 'Go on')] }],
    [
      'has a queued prompt of its own',
      {
        [CHAT]: SAID,
        [COPY]: [...forked(SAID), ...compacted(), { type: 'queue-operation', operation: 'enqueue', content: 'Go on' }],
      },
    ],
    [
      'heard from its own background work',
      { [CHAT]: SAID, [COPY]: [...forked(SAID), ...compacted(), user('u9', '<task-notification>done')] },
    ],
    ['has a message the original lost', { [CHAT]: SAID.slice(1), [COPY]: [...forked(SAID), ...compacted()] }],
    [
      'has a message the original says otherwise',
      { [CHAT]: [user('u1', 'Fix the import'), ...SAID.slice(1)], [COPY]: [...forked(SAID), ...compacted()] },
    ],
    ['has no original left', { [COPY]: [...forked(SAID), ...compacted()] }],
    ['was made from another copy', { [CHAT]: SAID, [COPY]: [...forked(SAID, id(3)), ...compacted()] }],
    ['was renamed', { [CHAT]: SAID, [COPY]: [...forked(SAID), ...compacted(), title(COPY, 'Export')] }],
  ];
  for (const [why, files] of kept) {
    test(`stays when it ${why}`, async () => {
      const { root, at } = homeOf(files);
      expect(brief(await sweep(root))).toEqual(KEPT);
      expect(existsSync(at(`${COPY}.jsonl`))).toBe(true);
    });
  }

  test('stays with a line that cannot be read', async () => {
    const { root, at } = homeOf({ [CHAT]: SAID, [COPY]: [...forked(SAID), ...compacted()] });
    const text = `not json\n${await Bun.file(at(`${COPY}.jsonl`)).text()}`;
    write(at(`${COPY}.jsonl`), text);
    utimesSync(at(`${COPY}.jsonl`), 1, 1);
    expect(brief(await sweep(root))).toEqual(KEPT);
  });

  test('stays when its session folder holds more than the record of its model calls', async () => {
    const { root, at } = homeOf({ [CHAT]: SAID, [COPY]: [...forked(SAID), ...compacted()] });
    write(at(`${COPY}/tool-results/big.txt`), 'kept');
    expect(brief(await sweep(root))).toEqual(KEPT);
    expect(existsSync(at(`${COPY}/tool-results/big.txt`))).toBe(true);
  });
});

describe('a copy in use', () => {
  const files: Files = { [CHAT]: SAID, [COPY]: [...forked(SAID), ...compacted()] };

  test("is not looked at when a chat uses it, when it is an hour young, or when T3 can't say", async () => {
    const { root, at } = homeOf(files);
    expect(await sweep(root, { sessions: [[CHAT, COPY]] })).toEqual([]);
    expect(await sweep(root, { sessions: [undefined] })).toEqual([]);
    expect(await sweep(homeOf(files, 0.5).root)).toEqual([]);
    expect(existsSync(at(`${COPY}.jsonl`))).toBe(true);
  });

  test('stays when T3 moved its chat to it meanwhile, a program runs it, or the programs are unknown', async () => {
    const { root } = homeOf(files);
    expect(brief(await sweep(root, { sessions: [[CHAT], [COPY]] }))).toEqual(KEPT);
    expect(brief(await sweep(root, { argvs: [['claude', `--resume=${COPY}`]] }))).toEqual(KEPT);
    expect(brief(await sweep(root, { argvs: [] }))).toEqual(KEPT);
    expect(brief(await sweep(root))).toEqual(GONE);
  });
});

describe('a session its chat was compacted out of', () => {
  const OLD: [string, string][] = [['1 older session of compacted chats', 'cleaned']];
  // the chat now: a fork T3 moved it to, two compactions on, so its rows name neither CHAT nor CHAT's ids
  const moved = (rows: Row[]): Row[] => [
    ...forked(rows, id(3)).map((r) => ({ ...r, uuid: `late-${String(r['uuid'])}` })),
    ...compacted(),
    title(COPY, 'Export'),
    answer('a9', 'And on'),
  ];
  const now: Using = { sessions: [[COPY]] };
  const enqueue: Row = { type: 'queue-operation', operation: 'enqueue', content: 'Go on' };

  test('goes once the chat holds everything said in it, and its other files stay', async () => {
    const own: Row[] = [
      { type: 'attachment', uuid: 'x1', attachment: { type: 'environment' } },
      enqueue,
      { type: 'queue-operation', operation: 'dequeue' },
      { type: 'api-request-blob', message: { role: 'user', content: 'All of it' } },
      title(CHAT, 'Export'),
    ];
    const { root, at } = homeOf({ [CHAT]: [...SAID, ...own], [COPY]: moved(SAID) });
    write(at(`${CHAT}/tool-results/big.txt`), 'kept');
    const items = await sweep(root, now);
    expect(brief(items)).toEqual(OLD);
    expect(items[0]?.bytes).toBeGreaterThan(5000);
    expect(existsSync(at(`${CHAT}.jsonl`))).toBe(false);
    expect(existsSync(at(`${CHAT}/tool-results/big.txt`))).toBe(true);
    expect(existsSync(at(`${COPY}.jsonl`))).toBe(true);
  });

  const queued = (prompt: string): Row => ({
    type: 'attachment',
    uuid: 'q1',
    attachment: { type: 'queued_command', prompt },
  });
  const kept: [string, Files, Using][] = [
    ['has an answer the chat lacks', { [CHAT]: [...SAID, answer('a3', 'Lost')], [COPY]: moved(SAID) }, now],
    ['has a queued prompt the chat lacks', { [CHAT]: [...SAID, queued('Go on')], [COPY]: moved(SAID) }, now],
    ['has a prompt still waiting to be read', { [CHAT]: [...SAID, enqueue], [COPY]: moved(SAID) }, now],
    ['only began like the chat', { [CHAT]: SAID, [COPY]: moved(SAID.slice(0, 1)) }, now],
    ['is still used by a chat', { [CHAT]: SAID, [COPY]: moved(SAID) }, { sessions: [[COPY, CHAT]] }],
    ['is run by a program', { [CHAT]: SAID, [COPY]: moved(SAID) }, { ...now, argvs: [['claude', `--resume=${CHAT}`]] }],
    ['was forked by the person', { [CHAT]: SAID, [COPY]: [...forked(SAID), title(COPY, 'My own fork')] }, now],
  ];
  for (const [why, files, using] of kept) {
    test(`stays when it ${why}`, async () => {
      const { root, at } = homeOf(files);
      expect(await sweep(root, using)).toEqual([]);
      expect(existsSync(at(`${CHAT}.jsonl`))).toBe(true);
    });
  }

  test('stays for an hour', async () => {
    const { root } = homeOf({ [CHAT]: SAID, [COPY]: moved(SAID) }, 0.5);
    expect(await sweep(root, now)).toEqual([]);
  });
});

test('any other session is left alone, and a planted link is never followed', async () => {
  const { root, at } = homeOf({ [CHAT]: SAID, [COPY]: [...forked(SAID), title(COPY, 'My own fork')] });
  expect(await sweep(root)).toEqual([]);
  const planted = mkdtempSync(join(tmpdir(), 'copies-'));
  homes.push(planted);
  write(join(planted, 'home/x'), '');
  symlinkSync(join(root, 'home/.claude'), join(planted, 'home/.claude'));
  expect(await sweep(planted)).toEqual([]);
  expect(existsSync(at(`${COPY}.jsonl`))).toBe(true);
});

test("the agent's own T3 is asked which sessions its chats use, and an older one that can't say loses nothing", async () => {
  const { root, at } = homeOf({ [CHAT]: SAID, [COPY]: [...forked(SAID), ...compacted()] });
  const fake = fakeHost();
  const copies = CleanupCopiesService.make(fake.host, procsOf([['t3', 'serve']]));
  fake.answer = switchedOn(() => accountsAnswer({ error: 'not found' }, 404));
  expect(await Effect.runPromise(copies.agent('sara', 'c1', root, false))).toEqual([]);
  let asked = '';
  const answering = (cmd: string[]) => {
    asked = cmd.join(' ');
    return accountsAnswer({ known: true, sessions: [CHAT] });
  };
  // switched off, or an agent too old to have the switch: nothing is looked at, a preview included
  const filesOnly = switchedOn(answering, chatCleanup({}, { files: EVERY_CHAT_CLEANUP.files }));
  for (const off of [filesOnly, () => accountsAnswer({ error: 'not found' }, 404)]) {
    fake.answer = off;
    for (const dry of [true, false]) expect(await Effect.runPromise(copies.agent('sara', 'c1', root, dry))).toEqual([]);
  }
  expect(existsSync(at(`${COPY}.jsonl`))).toBe(true);
  fake.answer = switchedOn(answering, chatCleanup({}, { copies: true }));
  expect(brief(await Effect.runPromise(copies.agent('sara', 'c1', root, false)))).toEqual(GONE);
  expect(asked).toEndWith('/api/t3/sessions');
  expect(existsSync(at(`${COPY}.jsonl`))).toBe(false);
});
