// The one T3 client: every service that controls T3 (Accounts' Docket runs, resumer, bridge and watches, the
// companion) goes through it. Each operation is an Effect with typed failures and one evlog wide event (`t3.<action>`:
// the chat, the action, its outcome and duration, and on failure why and how to fix it). Reads need only T3's userdata
// folder and database (the companion's read-only view has them); actions need its CLI and RPC, which only the agent has.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newestOwnerChat, readT3, type T3 as Db } from '@agentlab/t3db';
import {
  childrenOf,
  hasRunGoing,
  lastActivity,
  modelOf,
  modeOf,
  pendingOf,
  runsOf,
  runStatusOf,
  submittedBy,
  wasCompacted,
  type Pending,
  type RunsRead,
} from '@agentlab/t3db/chats';
import { landed, readTurn, startedWith } from '@agentlab/t3db/turns';
import { watch, type WatchAsk, type Watched } from '@agentlab/t3db/watch';
import type { Pick } from '@agentlab/review/triage';
import { Context, Duration, Effect, Layer, Option } from 'effect';
import { EvlogLogger, withLogger } from 'evlog/effect';
import * as cli from './cli.ts';
import { turnOf, type Turn } from './ended.ts';
import { failure, NotSettled, T3Refused, T3Unreachable, type T3Error } from './errors.ts';
import { claudeDefault, defaultSelection, modelArgs, modelId, strongestModel, type Model } from './models.ts';
import { environmentId, isRecord, serverStarted, str, type Json } from './runtime.ts';

export type { Pending, Turn, Watched, WatchAsk, Model, Pick };
export type { Exec, ExecOptions, Run } from './cli.ts';

// Where T3's files are: enough for reads.
export interface Where {
  userdata: string; // T3's userdata folder (~/.t3/userdata): its runtime file, settings, environment id
  db: string; // its database (statev2.sqlite)
}

// Where T3 is and how to run it: enough for actions too.
export interface Config extends Where, cli.Reach {
  state: string; // a private folder of agentlab's own, for files T3's CLI reads (a check's schema)
}

export interface ChatRuns extends RunsRead {
  restarted: number; // when the running T3 server started (epoch s, 0: unknown)
}

// A worktree T3 makes for a new chat: on `branch`, from `base` (the project's default branch when none).
export interface Tree {
  branch: string;
  base?: string;
}

export interface Start {
  project: string;
  title: string; // cut to 120
  prompt: string;
  model?: Model; // T3's own default when none
  tree?: Tree; // the chat runs in a worktree T3 makes and keeps
  // a start that was cut off (a timeout, a restart) is found instead of made again: its chat, titled the same since
  // `since` (epoch s), whose first message carries the key
  key?: { key: string; since: number };
  wait?: boolean; // T3 answers once the first turn is over
}

// Each check chat of a watch runs in it: Claude in its default permission mode, Codex untrusted in a read-only sandbox,
// so every tool that isn't plainly read-only waits on an answer.
export const APPROVAL_REQUIRED = 'approval-required';

export const SETTLE_WAIT_S = 20; // how long a stopped chat is read for before it counts as still running

export interface T3Reads {
  restarted: Effect.Effect<number>; // when the running T3 server started (epoch s, 0: unknown)
  turn(thread: string): Effect.Effect<Turn, T3Unreachable>;
  runs(thread: string): Effect.Effect<ChatRuns, T3Unreachable>;
  running(thread: string): Effect.Effect<boolean, T3Unreachable>; // a run of its own has no finished status
  children(thread: string): Effect.Effect<string[], T3Unreachable>;
  activity(thread: string): Effect.Effect<number, T3Unreachable>; // its or a child's newest activity (epoch s)
  landed(keys: readonly string[]): Effect.Effect<ReadonlySet<string>, T3Unreachable>; // keyed messages T3 has
  // the chat and the chats it started show no run going within waitS (read each second): NotSettled when they still do
  settled(thread: string, waitS?: number): Effect.Effect<void, T3Unreachable | NotSettled>;
  // any other read of T3's database, by one of @agentlab/t3db's queries
  read<A>(what: string, query: (db: Db) => A): Effect.Effect<A, T3Unreachable>;
}

export interface T3Client extends T3Reads {
  start(start: Start): Effect.Effect<string, T3Unreachable | T3Refused>; // its thread
  // a message into the chat (queued behind a running turn); with a key, sent once however often it is asked
  message(thread: string, text: string, key?: string): Effect.Effect<{ delivery: string }, T3Unreachable | T3Refused>;
  nudge(thread: string, text: string): Effect.Effect<void, T3Unreachable | T3Refused>; // carry an idle chat on
  // T3's Stop (its run, what is queued after it, the chats it started), confirmed once T3 shows it settled
  stop(thread: string, waitS?: number): Effect.Effect<void, T3Unreachable | T3Refused | NotSettled>;
  interrupt(thread: string): Effect.Effect<void, T3Unreachable | T3Refused>; // the same Stop, unconfirmed
  answer(thread: string, text: string): Effect.Effect<boolean, T3Unreachable | T3Refused>; // false: nothing asked
  configure(thread: string, selection: Json): Effect.Effect<void, T3Unreachable | T3Refused>; // next turn's model
  archive(thread: string): Effect.Effect<void, T3Unreachable | T3Refused>;
  settle(thread: string): Effect.Effect<void, T3Unreachable | T3Refused>; // out of the owner's way, still there
  setMode(thread: string, mode: string): Effect.Effect<void, T3Unreachable | T3Refused>;
  respond(
    thread: string,
    requestId: string,
    decision: 'accept' | 'decline',
  ): Effect.Effect<void, T3Unreachable | T3Refused>;
  // a check turn whose answer T3 holds to `schema`: the run it started
  ask(thread: string, text: string, schema: Json): Effect.Effect<string, T3Unreachable | T3Refused>;
  // a watch's check chat on T3's quick model: its first turn `primer` (waited for), then it is held to
  // approval-required mode; its thread and the model it runs
  startCheck(
    project: string,
    title: string,
    primer: string,
  ): Effect.Effect<{ thread: string; model: string }, T3Unreachable | T3Refused>;
  // drops the worktrees of the chat and the chats it started, keeping nothing: what it did
  release(thread: string): Effect.Effect<string, T3Unreachable | T3Refused>;
  limited: Effect.Effect<unknown, T3Unreachable>; // the chats a usage limit stopped (agent-t3 limited)
  settledRuns(runs: readonly string[]): Effect.Effect<unknown, T3Unreachable>; // why each stopped run needs no nudge
  pending(thread: string): Effect.Effect<Pending[], T3Unreachable>;
  runStatus(run: string): Effect.Effect<string, T3Unreachable>;
  submitted(run: string): Effect.Effect<unknown, T3Unreachable>; // what a check run handed T3's submit tool
  compacted(thread: string): Effect.Effect<boolean, T3Unreachable>;
  model(thread: string): Effect.Effect<string, T3Unreachable>;
  mode(thread: string): Effect.Effect<string, T3Unreachable>;
  appIds: Effect.Effect<{ environment: string; newest: string }>; // for links into T3's app ('' each until there is)
  watched(ask: WatchAsk): Effect.Effect<Watched, T3Unreachable>; // a hub ping poll's read
  selection: {
    default: () => Json | undefined; // T3's default model
    strongest: () => Json | undefined; // the strongest of its provider's models
    claude: () => boolean; // the default runs on Claude
  };
}

export class T3 extends Context.Service<T3, T3Client>()('agentlab/T3') {}

interface Fields {
  chat?: string;
  run?: string;
  project?: string;
  keys?: number;
}

// One operation as its own wide event. Reads emit only when they fail: a poll reads every few seconds.
function op<A, E extends T3Error>(
  action: string,
  fields: Fields,
  work: Effect.Effect<A, E>,
  emit: 'always' | 'onError' = 'always',
): Effect.Effect<A, E> {
  const told = (outcome: string, error?: E) =>
    Effect.flatMap(Effect.serviceOption(EvlogLogger), (log) =>
      Effect.sync(() => {
        if (Option.isNone(log)) return;
        log.value.set({ t3: { outcome } });
        if (error) log.value.error(error.cause, { t3: { tag: error._tag, why: error.why } });
      }),
    );
  return work.pipe(
    Effect.tap(() => told('ok')),
    Effect.tapError((e) => told(e._tag, e)),
    withLogger(`t3.${action}`, { fields: { t3: { action, ...fields } }, emit }),
  );
}

function reading<A>(where: Where, what: string, query: (db: Db) => A): Effect.Effect<A, T3Unreachable> {
  return Effect.try({
    try: () => readT3(where.db, query),
    catch: (e) => T3Unreachable.of(`read ${what}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)),
  });
}

// A read for code that can't wait (a companion's pass, a sync scan), by one of @agentlab/t3db's queries: its value
// now, or T3Unreachable thrown for the caller to log. Wide events are async, so these have none.
export function readNow<A>(where: Where, what: string, query: (db: Db) => A): A {
  try {
    return readT3(where.db, query);
  } catch (e) {
    throw T3Unreachable.of(`read ${what}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
}

function chatRuns(where: Where, thread: string): Effect.Effect<ChatRuns, T3Unreachable> {
  return Effect.map(
    reading(where, 'its runs', (db) => runsOf(db, thread)),
    (r) => ({ ...r, restarted: serverStarted(where.userdata) }),
  );
}

// The reads, wherever T3's userdata folder and database can be read.
export function reads(where: Where): T3Reads {
  const read = <A>(what: string, query: (db: Db) => A) => reading(where, what, query);
  const restarted = Effect.sync(() => serverStarted(where.userdata));
  const runs = (thread: string) => chatRuns(where, thread);
  return {
    restarted,
    turn: (thread) =>
      op(
        'turn',
        { chat: thread },
        Effect.map(
          read('its turn', (db) => readTurn(db, thread)),
          (r) => turnOf(r, serverStarted(where.userdata)),
        ),
        'onError',
      ),
    runs: (thread) => op('runs', { chat: thread }, runs(thread), 'onError'),
    running: (thread) =>
      op(
        'running',
        { chat: thread },
        read('its runs', (db) => hasRunGoing(db, thread)),
        'onError',
      ),
    children: (thread) =>
      op(
        'children',
        { chat: thread },
        read('its children', (db) => childrenOf(db, thread)),
        'onError',
      ),
    activity: (thread) =>
      op(
        'activity',
        { chat: thread },
        read('its activity', (db) => lastActivity(db, thread)),
        'onError',
      ),
    landed: (keys) =>
      op(
        'landed',
        { keys: keys.length },
        Effect.map(
          read('its messages', (db) => landed(db, keys.map(cli.messageIdOf))),
          (ids) => new Set(keys.filter((k) => ids.has(cli.messageIdOf(k)))),
        ),
        'onError',
      ),
    settled: (thread, waitS = SETTLE_WAIT_S) => op('settled', { chat: thread }, settles(runs, thread, waitS)),
    read: (what, query) => op('read', {}, read(what, query), 'onError'),
  };
}

// Reads the chat each second until T3 shows it and the chats it started with no run going, for up to waitS.
function settles(
  runs: (thread: string) => Effect.Effect<ChatRuns, T3Unreachable>,
  thread: string,
  waitS: number,
): Effect.Effect<void, T3Unreachable | NotSettled> {
  return Effect.gen(function* settles() {
    for (let waited = 0; ; waited += 1) {
      const r = yield* runs(thread);
      if (!r.going.length) return;
      if (waited >= waitS) {
        const going = r.going.map((g) => `${g.thread} (${g.status || 'unset'})`).join(', ');
        return yield* Effect.fail(NotSettled.of(`T3 still shows ${going} running after ${waitS} s`));
      }
      yield* Effect.sleep(Duration.seconds(1));
    }
  });
}

// T3 in the agent: its reads and its actions.
export function client(c: Config): T3Client {
  const r = reads(c);
  const read = <A>(what: string, query: (db: Db) => A) => reading(c, what, query);
  const call = <A>(label: string, work: () => Promise<A>): Effect.Effect<A, T3Unreachable | T3Refused> =>
    Effect.tryPromise({ try: work, catch: (e) => failure(label, e) });
  const threaded = (label: string, args: string[], text: string, fallback: string) =>
    Effect.flatMap(
      call(label, () => cli.thread(c, args, text)),
      (t) => (t.ok ? Effect.succeed(t) : Effect.fail(failure(label, cli.threadFailure(t, fallback)))),
    );
  const command = (label: string, cmd: Json) => call(label, () => cli.orchestrate(c, label, cmd));

  const defaultBase = (project: string) =>
    Effect.promise(async () => {
      const got = await c.exec(['git', '-C', project, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
        timeoutMs: 30_000,
      });
      return got.code === 0 ? got.stdout.trim() || 'HEAD' : 'HEAD';
    });

  const startNew = (s: Start, prompt: string) =>
    Effect.gen(function* startNew() {
      const tree = s.tree
        ? ['--worktree', s.tree.base || (yield* defaultBase(s.project)), '--branch', s.tree.branch]
        : [];
      const args = [
        'start',
        '--json',
        ...(s.title ? ['--title', s.title.slice(0, 120)] : []),
        ...(s.model ? modelArgs(c.userdata, s.model) : []),
        ...tree,
        ...(s.wait ? ['--wait'] : []),
        s.project,
        '-',
      ];
      const t = yield* threaded('start a chat', args, prompt, 'T3 did not start it');
      const thread = str(t.out['threadId']);
      if (!thread) return yield* Effect.fail(T3Refused.of('start a chat: T3 did not start it'));
      return thread;
    });

  const start = (s: Start) =>
    Effect.gen(function* start() {
      if (!s.key) return yield* startNew(s, s.prompt);
      const marker = `(docket:${s.key.key})`;
      const since = s.key.since - 5;
      const found = yield* read('its starts', (db) => startedWith(db, s.title.slice(0, 120), since, marker));
      return found || (yield* startNew(s, `${s.prompt}\n\n${marker}`));
    });

  const interrupt = (thread: string) =>
    command('stop a chat', { type: 'thread.stop', threadId: thread, reason: 'Stopped by agentlab' });

  const answer = (thread: string, text: string) =>
    Effect.gen(function* answer() {
      const replies = yield* call('answer a question', () =>
        cli.withTools(c, 'companion answer', async (t3) => {
          const listed = await t3.call('t3_pending_request_list', { threadId: thread });
          const ids = isRecord(listed) && Array.isArray(listed['requestIds']) ? listed['requestIds'].map(str) : [];
          const out: { requestId: string; answers: Record<string, string> }[] = [];
          for (const requestId of ids) {
            const got = await t3.call('t3_pending_request_read', { threadId: thread, requestId });
            const questions = isRecord(got) && Array.isArray(got['questions']) ? got['questions'].filter(isRecord) : [];
            const answers: Record<string, string> = {};
            for (const q of questions) answers[str(q['id'])] = text;
            if (!questions.length) answers['0'] = text;
            out.push({ requestId, answers });
          }
          return out;
        }),
      );
      for (const reply of replies) {
        yield* command('companion answer', { type: 'runtime-request.respond', threadId: thread, ...reply });
      }
      return replies.length > 0;
    });

  const release = (thread: string) =>
    Effect.gen(function* release() {
      const trees = yield* call('read its worktrees', () => cli.agentT3(c, 'worktrees-of', thread));
      if (!isRecord(trees))
        return yield* Effect.fail(T3Unreachable.of('T3 could not say which worktrees the chat has'));
      const there = Object.keys(trees).filter((w) => existsSync(w));
      if (!there.length) return 'no worktrees left';
      const done = yield* Effect.promise(() =>
        c.exec(['agent-worktree-remove'], {
          input: there.map((w) => `${w}\n`).join(''),
          env: { ...process.env, DISCARD: '1', DRY: '' },
          timeoutMs: 1_800_000,
        }),
      );
      return done.stdout.trim().split('\n').at(-1) || done.stderr.trim().slice(-300);
    });

  const ask = (thread: string, text: string, schema: Json) =>
    Effect.gen(function* ask() {
      const file = join(c.state, 'check-schema.json');
      mkdirSync(c.state, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(schema), { mode: 0o600 });
      const args = ['send', '--json', '--output-schema', file, thread, '-'];
      const t = yield* threaded('ask a check', args, text, 'T3 did not take it');
      const run = str(t.out['runId']);
      if (!run) return yield* Effect.fail(T3Refused.of('ask a check: T3 did not take it'));
      return run;
    });

  const helper = (label: string, ...args: string[]) =>
    Effect.flatMap(
      Effect.promise(() => cli.agentT3(c, ...args)),
      (got) =>
        got === undefined ? Effect.fail(T3Unreachable.of(`${label}: agent-t3 could not say`)) : Effect.succeed(got),
    );

  return {
    ...r,
    start: (s) => op('start', { project: s.project, ...(s.key ? { keys: 1 } : {}) }, start(s)),
    message: (thread, text, key) =>
      op(
        'message',
        { chat: thread, ...(key ? { keys: 1 } : {}) },
        key
          ? Effect.as(command('send a message', cli.dispatchOf(thread, key, text)), { delivery: '' })
          : Effect.map(
              threaded('send a message', ['send', '--json', thread, '-'], text, 'T3 did not take it'),
              (t) => ({
                delivery: str(t.out['delivery']),
              }),
            ),
      ),
    nudge: (thread, text) =>
      op(
        'nudge',
        { chat: thread },
        Effect.asVoid(threaded('nudge', ['send', '--json', thread, '-'], text, 'T3 did not take it')),
      ),
    stop: (thread, waitS = SETTLE_WAIT_S) =>
      op(
        'stop',
        { chat: thread },
        Effect.andThen(
          interrupt(thread),
          settles((t) => chatRuns(c, t), thread, waitS),
        ),
      ),
    interrupt: (thread) => op('interrupt', { chat: thread }, Effect.asVoid(interrupt(thread))),
    answer: (thread, text) => op('answer', { chat: thread }, answer(thread, text)),
    configure: (thread, selection) =>
      op(
        'configure',
        { chat: thread },
        Effect.asVoid(
          command('companion model', {
            type: 'thread.model-selection.set',
            threadId: thread,
            modelSelection: selection,
          }),
        ),
      ),
    archive: (thread) =>
      op(
        'archive',
        { chat: thread },
        Effect.asVoid(command('companion archive', { type: 'thread.archive', threadId: thread })),
      ),
    settle: (thread) =>
      op(
        'settle',
        { chat: thread },
        Effect.asVoid(command('watch check settle', { type: 'thread.settle', threadId: thread })),
      ),
    setMode: (thread, mode) =>
      op(
        'mode',
        { chat: thread },
        Effect.asVoid(
          command('watch check mode', { type: 'thread.runtime-mode.set', threadId: thread, runtimeMode: mode }),
        ),
      ),
    respond: (thread, requestId, decision) =>
      op(
        'respond',
        { chat: thread },
        Effect.asVoid(
          command('watch check gate', { type: 'runtime-request.respond', threadId: thread, requestId, decision }),
        ),
      ),
    ask: (thread, text, schema) => op('ask', { chat: thread }, ask(thread, text, schema)),
    startCheck: (project, title, primer) =>
      op(
        'start-check',
        { project },
        Effect.gen(function* startCheck() {
          const thread = yield* start({ project, title, prompt: primer, model: { kind: 'fast' }, wait: true });
          yield* command('watch check mode', {
            type: 'thread.runtime-mode.set',
            threadId: thread,
            runtimeMode: APPROVAL_REQUIRED,
          });
          return { thread, model: modelId(c.userdata, { kind: 'fast' }) };
        }),
      ),
    release: (thread) => op('release', { chat: thread }, release(thread)),
    limited: op('limited', {}, helper('read the limited chats', 'limited'), 'onError'),
    settledRuns: (runs) =>
      op(
        'settled-runs',
        {},
        runs.length ? helper('read settled runs', 'settled', ...runs) : Effect.succeed({}),
        'onError',
      ),
    pending: (thread) =>
      op(
        'pending',
        { chat: thread },
        read('its approvals', (db) => pendingOf(db, thread)),
        'onError',
      ),
    runStatus: (run) =>
      op(
        'run-status',
        { run },
        read('its run', (db) => runStatusOf(db, run)),
        'onError',
      ),
    submitted: (run) =>
      op(
        'submitted',
        { run },
        Effect.map(
          read('its answer', (db) => submittedBy(db, run)),
          (json) => {
            try {
              return typeof json === 'string' ? (JSON.parse(json) as unknown) : undefined;
            } catch {
              return undefined;
            }
          },
        ),
        'onError',
      ),
    compacted: (thread) =>
      op(
        'compacted',
        { chat: thread },
        read('its items', (db) => wasCompacted(db, thread)),
        'onError',
      ),
    model: (thread) =>
      op(
        'model',
        { chat: thread },
        read('its model', (db) => modelOf(db, thread)),
        'onError',
      ),
    mode: (thread) =>
      op(
        'mode-read',
        { chat: thread },
        read('its mode', (db) => modeOf(db, thread)),
        'onError',
      ),
    appIds: Effect.sync(() => {
      let newest = '';
      try {
        newest = readT3(c.db, newestOwnerChat);
      } catch {
        newest = ''; // no database yet
      }
      return { environment: environmentId(c.userdata), newest };
    }),
    watched: (ask) =>
      op(
        'watched',
        {},
        read('a ping poll', (db) => watch(db, ask)),
        'onError',
      ),
    selection: {
      default: () => defaultSelection(c.userdata),
      strongest: () => strongestModel(c.userdata),
      claude: () => claudeDefault(c.userdata),
    },
  };
}

export function layer(c: Config): Layer.Layer<T3> {
  return Layer.succeed(T3, client(c));
}
