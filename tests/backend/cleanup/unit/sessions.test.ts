// Claude's and Codex's own files of old chats: whose go when, over a made-up home.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DAY_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { CleanupScanService } from '#backend/src/features/cleanup/scan.service.ts';
import { CleanupSessionsService } from '#backend/src/features/cleanup/sessions.service.ts';
import {
  accountsAnswer,
  chatCleanup,
  EVERY_CHAT_CLEANUP,
  fakeHost,
  switchedOn,
  write,
} from '#tests/backend/support/host/helpers.ts';

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [MINE, HELPER, AGENTS, GONE] = [id(1), id(2), id(3), id(4)];
const CHATS = { known: true, sessions: [MINE, HELPER, AGENTS], own: [MINE], helpers: [HELPER] };
const PROJECT = 'home/.claude/projects/-workspace-app';

const fake = fakeHost();
const sessions = CleanupSessionsService.make(fake.host, CleanupScanService.make(fake.host));
const homes: string[] = [];
const answering = switchedOn(() => accountsAnswer(CHATS));
beforeAll(() => {
  fake.answer = answering;
});
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true });
});

// A home with these files, each last written so many days ago.
function homeOf(files: Record<string, number>): string {
  const root = mkdtempSync(join(tmpdir(), 'sessions-'));
  homes.push(root);
  const age = (path: string, days: number): void => {
    const when = (Date.now() - days * DAY_MS) / SECOND_MS;
    utimesSync(path, when, when);
  };
  for (const [path, days] of Object.entries(files)) {
    write(join(root, path), 'x'.repeat(5000));
    age(join(root, path), days);
  }
  for (const f of readdirSync(root, { recursive: true, withFileTypes: true }))
    if (f.isDirectory()) age(join(f.parentPath, f.name), 90);
  return root;
}

// The home's files after a cleanup.
async function left(root: string, { full = false, dry = false } = {}): Promise<string[]> {
  await Effect.runPromise(sessions.agent('sara', 'c1', root, dry, full));
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => relative(root, join(f.parentPath, f.name)))
    .toSorted();
}

test("a person's chat keeps its files at any age, a helper's go after a week, the others after a month", async () => {
  const at = (session: string, days: number) => ({ [`${PROJECT}/${session}.jsonl`]: days });
  expect(await left(homeOf(at(MINE, 400)), { full: true })).toHaveLength(1);
  expect(await left(homeOf(at(HELPER, 6)))).toHaveLength(1);
  expect(await left(homeOf(at(HELPER, 8)))).toEqual([]);
  for (const session of [AGENTS, GONE]) {
    expect(await left(homeOf(at(session, 20)))).toHaveLength(1);
    expect(await left(homeOf(at(session, 20)), { full: true })).toEqual([]);
    expect(await left(homeOf(at(session, 31)))).toEqual([]);
  }
});

test("Codex's session files follow the same rules", async () => {
  const at = (session: string): string =>
    `home/.codex/sessions/2026/10/01/rollout-2026-10-01T10-00-00-${session}.jsonl`;
  const root = homeOf({ [at(MINE)]: 40, [at(HELPER)]: 8, [at(AGENTS)]: 8, [at(GONE)]: 40 });
  expect(await left(root)).toEqual([at(MINE), at(AGENTS)]);
});

test("a session's folder goes with it, once nothing in either was written to", async () => {
  const [log, output] = [`${PROJECT}/${HELPER}.jsonl`, `${PROJECT}/${HELPER}/tool-results/a.txt`];
  expect(await left(homeOf({ [log]: 9, [output]: 2 }))).toEqual([log, output]);
  const root = homeOf({ [log]: 9, [output]: 20 });
  expect(await left(root)).toEqual([]);
  expect(existsSync(join(root, PROJECT, HELPER))).toBe(false);
});

test("Claude's memory notes and settings are never touched", async () => {
  const kept = [`${PROJECT}/memory/MEMORY.md`, `${PROJECT}/memory/a-rule.md`, 'home/.claude/settings.json'];
  expect(await left(homeOf(Object.fromEntries(kept.map((path) => [path, 400]))), { full: true })).toEqual(
    kept.toSorted(),
  );
});

test("while its T3 can't say whose chats they are, an older agent's included, no session goes", async () => {
  const files = { [`${PROJECT}/${HELPER}.jsonl`]: 90, [`${PROJECT}/${GONE}.jsonl`]: 90 };
  for (const answer of [
    { known: true, sessions: [HELPER] },
    { ...CHATS, known: false },
  ]) {
    fake.answer = switchedOn(() => accountsAnswer(answer));
    expect(await left(homeOf(files))).toHaveLength(2);
  }
  fake.answer = switchedOn(() => accountsAnswer({ error: 'not found' }, 404));
  expect(await left(homeOf(files))).toHaveLength(2);
  fake.answer = answering;
});

test('the files go after the days the owner set, sooner while storage fills and never later for it', async () => {
  const at = (session: string, days: number) => ({ [`${PROJECT}/${session}.jsonl`]: days });
  const set = (rule: { deletedDays: number; days: number; fullDays: number }) => {
    fake.answer = switchedOn(() => accountsAnswer(CHATS), chatCleanup({}, { files: { on: true, ...rule } }));
  };
  set({ deletedDays: 3, days: 60, fullDays: 10 });
  expect(await left(homeOf(at(HELPER, 2)))).toHaveLength(1);
  expect(await left(homeOf(at(HELPER, 4)))).toEqual([]);
  expect(await left(homeOf(at(AGENTS, 59)))).toHaveLength(1);
  expect(await left(homeOf(at(AGENTS, 61)))).toEqual([]);
  expect(await left(homeOf(at(AGENTS, 11)), { full: true })).toEqual([]);
  expect(await left(homeOf(at(MINE, 400)), { full: true })).toHaveLength(1);
  // a full-storage time longer than the normal one does not make files stay
  set({ deletedDays: 3, days: 5, fullDays: 90 });
  expect(await left(homeOf(at(HELPER, 4)), { full: true })).toEqual([]);
  expect(await left(homeOf(at(AGENTS, 6)), { full: true })).toEqual([]);
  fake.answer = answering;
});

test('switched off, or with an agent too old or unreachable to say, no session goes, storage full or not', async () => {
  const chats = () => accountsAnswer(CHATS);
  const files = { [`${PROJECT}/${HELPER}.jsonl`]: 400, [`${PROJECT}/${GONE}.jsonl`]: 400 };
  const stale = `home/.claude/session-env/${GONE}/env.sh`;
  for (const answer of [
    switchedOn(chats, chatCleanup()),
    switchedOn(chats, { ...EVERY_CHAT_CLEANUP, files: chatCleanup().files }),
    (cmd: string[]) => (cmd.at(-1)?.endsWith('/api/t3/chat-cleanup') ? accountsAnswer({}, 404) : chats()),
    () => ({ code: 7, out: '' }),
  ]) {
    fake.answer = answer;
    // Claude Code's own records are no chats: they go either way
    expect(await left(homeOf({ ...files, [stale]: 31 }), { full: true })).toEqual(Object.keys(files).toSorted());
  }
  fake.answer = answering;
});

test("Claude Code's records of old sessions go after a month, and a dry run only counts", async () => {
  const [stale, fresh] = [`home/.claude/session-env/${GONE}/env.sh`, `home/.claude/session-env/${MINE}/env.sh`];
  const helper = `${PROJECT}/${HELPER}.jsonl`;
  const root = homeOf({ [stale]: 31, [fresh]: 2, [helper]: 8 });
  const used = statSync(join(root, helper)).blocks * 512;
  const items = await Effect.runPromise(sessions.agent('sara', 'c1', root, true, false));
  expect(items.map((i) => [i.name, i.why, i.bytes])).toEqual([
    ["Claude's and Codex's files of 1 old chat", "helpers' chats and deleted ones, untouched 7 days", used],
    ['1 record Claude Code kept of old sessions', '30 days old', 0],
  ]);
  expect(await left(root, { dry: true })).toHaveLength(3);
  expect(await left(root)).toEqual([fresh]);
});
