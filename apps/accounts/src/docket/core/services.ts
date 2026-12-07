// What the Docket core needs from outside it, each a service: T3's chats, the Docket service's link, GitHub and the
// run's jobs, plus the agent's own wiring (Deps). The live Layer is built from the agent's PipelineDeps; tests give
// fakes as Layers of their own (PipelineDeps.layer). Every call has a timeout and a few quick tries for a blip
// (a socket that dropped, T3 restarting); what is left is a typed failure the caller decides on.
import { CallError } from '@agentlab/contracts';
import { Clock, Context, Duration, Effect, Layer, Schedule, Semaphore } from 'effect';
import { withLogger } from 'evlog/effect';
import type { Pick } from '@agentlab/review/triage';
import type { ChatRuns, Chats, Turn } from '../chats.ts';
import type { PipelineDeps } from '../pipeline.ts';
import type { ToDocket } from '../link.ts';
import type { Lane } from '../owed.ts';
import type { Tree } from '../../t3.ts';
import { DocketRefused, GitHubFailed, LinkDown, T3Refused, T3Unreachable, type DocketError } from './errors.ts';
import { failed, type Fields } from './log.ts';

const CALL_TIMEOUT = Duration.seconds(30);
// a blip, tried again at once inside the same try: 1 s, 2 s, 4 s
const BLIP = { schedule: Schedule.exponential('1 second'), times: 3 } as const;

export class Deps extends Context.Service<Deps, PipelineDeps>()('docket/Deps') {}

export interface T3Chats {
  // a chat for `key`: the one a cut-off start made since `since` (epoch s), else a new one; its thread
  startKeyed(
    key: string,
    since: number,
    project: string,
    title: string,
    message: string,
    fast: boolean | Pick,
    tree: Tree,
  ): Effect.Effect<string, T3Unreachable | T3Refused>;
  dispatch(thread: string, key: string, text: string): Effect.Effect<void, T3Unreachable | T3Refused>; // once per key
  send(thread: string, text: string): Effect.Effect<void, T3Unreachable | T3Refused>;
  landed(keys: readonly string[]): Effect.Effect<ReadonlySet<string>, T3Unreachable>;
  turn(thread: string): Effect.Effect<Turn, T3Unreachable>;
  runs(thread: string): Effect.Effect<ChatRuns, T3Unreachable>;
  stop(thread: string): Effect.Effect<void, T3Unreachable | T3Refused>;
  restarted: Effect.Effect<number>; // when the running T3 server started (epoch s, 0: unknown)
}
export class T3 extends Context.Service<T3, T3Chats>()('docket/T3') {}

export interface DocketLink {
  report(input: Parameters<ToDocket['report']>[0]): Effect.Effect<void, LinkDown | DocketRefused>;
  split(input: Parameters<ToDocket['split']>[0]): Effect.Effect<{ issues: string[] }, LinkDown | DocketRefused>;
}
export class Link extends Context.Service<Link, DocketLink>()('docket/Link') {}

export interface GitHubCli {
  gh(args: string[]): Effect.Effect<{ code: number; out: string }, GitHubFailed>;
}
export class GitHub extends Context.Service<GitHub, GitHubCli>()('docket/GitHub') {}

export interface RunJobs {
  kick(runId: string, delayMs?: number): Effect.Effect<void>; // the run's next tick
  drain(runId: string, lane: Lane, delayMs?: number): Effect.Effect<void>; // its effects in that lane
}
export class Jobs extends Context.Service<Jobs, RunJobs>()('docket/Jobs') {}

export type Services = Deps | T3 | Link | GitHub | Jobs;

const UNREACHABLE = /ECONNREFUSED|ECONNRESET|EPIPE|socket|closed|timed? ?out|not running|unavailable|fetch failed/i;

function t3Failure(label: string, error: unknown): T3Unreachable | T3Refused {
  const why = `${label}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
  return UNREACHABLE.test(why) ? T3Unreachable.of(why) : T3Refused.of(why);
}

// One call out: a timeout, a few quick tries for a blip, the rest typed.
function call<A, E extends DocketError>(
  label: string,
  work: Effect.Effect<A, E>,
  timedOut: (why: string) => E,
): Effect.Effect<A, E> {
  return work.pipe(
    Effect.timeoutOrElse({
      duration: CALL_TIMEOUT,
      orElse: () => Effect.fail(timedOut(`${label}: no answer in 30 s`)),
    }),
    Effect.retry({ ...BLIP, while: (e: E) => e._tag === 'T3Unreachable' || e._tag === 'LinkDown' }),
  );
}

function t3Call<A>(label: string, run: () => Promise<A>): Effect.Effect<A, T3Unreachable | T3Refused> {
  const work = Effect.tryPromise({ try: run, catch: (e) => t3Failure(label, e) });
  return call<A, T3Unreachable | T3Refused>(label, work, (why) => T3Unreachable.of(why));
}

function t3Read<A>(label: string, run: () => Promise<A>): Effect.Effect<A, T3Unreachable> {
  const work = Effect.tryPromise({ try: run, catch: (e) => T3Unreachable.of(`${label}: ${String(e)}`.slice(0, 300)) });
  return call(label, work, (why) => T3Unreachable.of(why));
}

function sent(label: string, run: () => Promise<{ ok: true } | { ok: false; why: string }>) {
  return t3Call(label, run).pipe(Effect.flatMap((r) => (r.ok ? Effect.void : Effect.fail(t3Failure(label, r.why)))));
}

function linkCall<A>(d: PipelineDeps, label: string, run: (client: ToDocket) => Promise<A>) {
  const work = Effect.suspend(() => {
    const client = d.link();
    if (!client) return Effect.fail(LinkDown.of('not linked right now'));
    return Effect.tryPromise({
      try: () => run(client),
      catch: (e): LinkDown | DocketRefused =>
        e instanceof CallError && e.status === 409
          ? DocketRefused.of(`${label}: ${e.message}`.slice(0, 300))
          : LinkDown.of(`${label}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)),
    });
  });
  return call<A, LinkDown | DocketRefused>(label, work, (why) => LinkDown.of(why));
}

// T3 as the live service reaches it, through the agent's chats.
export function liveT3(c: Chats): T3Chats {
  return {
    startKeyed: (key, since, project, title, message, fast, tree) =>
      t3Call('start a chat', () => c.startKeyed(key, since, project, title, message, fast, tree)).pipe(
        Effect.flatMap((r) =>
          'error' in r ? Effect.fail(t3Failure('start a chat', r.error)) : Effect.succeed(r.thread),
        ),
      ),
    dispatch: (thread, key, text) => sent('send a message', () => c.dispatch(thread, key, text)),
    send: (thread, text) => sent('send a message', () => c.send(thread, text)),
    landed: (keys) => t3Read('read its messages', () => c.landed(keys)),
    turn: (thread) => t3Read('read its turn', () => c.turn(thread)),
    runs: (thread) => t3Read('read its runs', () => c.runs(thread)),
    stop: (thread) => t3Call('stop a chat', () => c.stop(thread)),
    restarted: Effect.sync(() => c.restarted()),
  };
}

// The live services, from the agent's wiring.
export function liveLayer(d: PipelineDeps): Layer.Layer<Services> {
  return Layer.mergeAll(
    Layer.succeed(Deps, d),
    Layer.succeed(T3, liveT3(d.chats)),
    Layer.succeed(Link, {
      report: (input) => linkCall(d, 'report', (client) => client.report(input)).pipe(Effect.asVoid),
      split: (input) => linkCall(d, 'split', (client) => client.split(input)),
    }),
    Layer.succeed(GitHub, {
      gh: (args) =>
        Effect.tryPromise({ try: () => d.gh(args), catch: (e) => GitHubFailed.of(String(e).slice(0, 300)) }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.minutes(2),
            orElse: () => Effect.fail(GitHubFailed.of(`gh ${args[0] ?? ''} ${args[1] ?? ''}: no answer in 2 minutes`)),
          }),
        ),
    }),
    Layer.succeed(Jobs, {
      kick: (runId, delayMs) => Effect.promise(() => d.kick(runId, delayMs)),
      drain: (runId, lane, delayMs) => Effect.promise(() => d.drain(runId, lane, delayMs)),
    }),
  );
}

// Now, in epoch seconds (the unit runs.db keeps), from Effect's clock (a TestClock in tests).
export const nowS: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, (ms) => ms / 1000);

// One unit at a time under a key (a run's moves, its tick, one lane of its effects): Accounts is the only process
// that moves runs, so a lock in it is enough.
const locks = new Map<string, Semaphore.Semaphore>();
export function locked<A, E, R>(key: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  let lock = locks.get(key);
  if (!lock) {
    lock = Semaphore.makeUnsafe(1);
    locks.set(key, lock);
  }
  return lock.withPermits(1)(work);
}

// Runs a unit of the core as one wide event (`docket.<action>`), with the live services or the test's; a cancel of
// `signal` interrupts it. Its typed failure rejects, after the event logged its why and fix.
export function run<A>(
  d: PipelineDeps,
  action: string,
  fields: Fields,
  program: Effect.Effect<A, DocketError, Services>,
  signal?: AbortSignal,
): Promise<A> {
  const unit = program.pipe(Effect.tapError(failed), Effect.provide(d.layer ?? liveLayer(d)));
  return Effect.runPromise(unit.pipe(withLogger(`docket.${action}`, { fields })), signal ? { signal } : undefined);
}
