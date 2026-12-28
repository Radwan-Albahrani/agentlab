// Shared builds in the agent's Accounts app: what `shared-build` asks, passed to Docket over the link, and the tickets of
// the files Docket then fetches or brings over its own connection (the door). A ticket is one transfer's file, so Docket
// reaches no other path.
import { randomBytes } from 'node:crypto';
import { buildFileName } from '@agentlab/core/build-rules';
import type { agentBuilds, DoorResult, Looked } from '@agentlab/core/builds';
import { CallError } from '@agentlab/core';
import type { Input, Output } from '@agentlab/core/rpc';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Deferred, Effect, Layer } from 'effect';
import type { Readable } from 'node:stream';
import { BuildsFailed } from './errors.ts';
import { BuildsFilesClient, type Digest } from './files.client.ts';
import { BuildsLink } from './utils/link.ts';

type In<K extends keyof typeof agentBuilds> = Input<(typeof agentBuilds)[K]>;
type Out<K extends keyof typeof agentBuilds> = Output<(typeof agentBuilds)[K]>;
type LinkClient = NonNullable<ReturnType<(typeof BuildsLink)['Service']['client']>>;

const ANSWER_MS = 8000; // Docket answers a call at once: past this it isn't reachable
const TRANSFER_MS = 30 * 60_000;
const QUIET_MS = 10_000; // Docket's word follows the last byte at once
const UNAVAILABLE = 'shared builds aren’t available right now: build it yourself';

interface Ticket {
  path: string; // the file to send, or where to put the one arriving
  digest?: Digest; // of a file to send
  readonly streams: Map<Readable, () => number>; // those open, each with the bytes it has moved
  stoppedMs: number; // when the last one closed (0: none has yet)
  readonly done: Deferred.Deferred<DoorResult>;
}

export class BuildsAgentService extends Context.Service<
  BuildsAgentService,
  {
    readonly get: (input: In<'get'>) => Effect.Effect<Looked, BuildsFailed>;
    readonly put: (input: In<'put'>) => Effect.Effect<Out<'put'>, BuildsFailed>;
    readonly release: (input: In<'release'>) => Effect.Effect<Out<'release'>, BuildsFailed>;
    readonly drop: (input: In<'drop'>) => Effect.Effect<Out<'drop'>, BuildsFailed>;
    readonly list: Effect.Effect<Out<'list'>, BuildsFailed>;
    // the file behind a ticket, for Docket to fetch
    readonly source: (ticket: string) => Effect.Effect<(Digest & { stream: Readable }) | undefined>;
    // the file Docket brings for a ticket
    readonly sink: (ticket: string, from: Readable, digest: Digest) => Effect.Effect<DoorResult | undefined>;
    // how a fetched file fared at Docket
    readonly outcome: (ticket: string, result: DoorResult) => Effect.Effect<void>;
  }
>()('agentlab/builds/BuildsAgentService', {
  make: Effect.gen(function* make() {
    const link = yield* BuildsLink;
    const files = yield* BuildsFilesClient;
    const tickets = new Map<string, Ticket>();

    // one call to Docket, or why there is none to make
    const call = <A>(work: (client: LinkClient) => Promise<A>): Effect.Effect<A, BuildsFailed> =>
      Effect.suspend(() => {
        const client = link.client();
        if (!client) return Effect.fail(new BuildsFailed({ message: `Docket isn’t reachable: ${UNAVAILABLE}` }));
        return Effect.tryPromise({
          try: () => work(client),
          catch: (error) =>
            new BuildsFailed({
              message:
                error instanceof CallError && error.status !== 404 && error.status !== 0
                  ? error.message
                  : error instanceof CallError && error.status === 404
                    ? UNAVAILABLE
                    : errorText(error),
            }),
        }).pipe(
          Effect.timeoutOrElse({
            duration: ANSWER_MS,
            orElse: () => Effect.fail(new BuildsFailed({ message: `Docket isn’t reachable: ${UNAVAILABLE}` })),
          }),
        );
      });

    // runs `work` with a ticket of its own, dropped after
    const ticketed = <A>(
      path: string,
      digest: Digest | undefined,
      work: (id: string, ticket: Ticket) => Effect.Effect<A, BuildsFailed>,
    ) =>
      Effect.gen(function* ticketing() {
        const id = randomBytes(16).toString('hex');
        const done = yield* Deferred.make<DoorResult>();
        const ticket: Ticket = { path, streams: new Map(), stoppedMs: 0, done, ...(digest ? { digest } : {}) };
        tickets.set(id, ticket);
        return yield* Effect.ensuring(
          work(id, ticket),
          Effect.sync(() => {
            tickets.delete(id);
            // Docket's end may have gone without a word: an open stream would hold the connection, and the app's close
            for (const stream of ticket.streams.keys()) stream.destroy();
          }),
        );
      });

    const quiet = link.quietMs ?? QUIET_MS;
    const closed = (ticket: Ticket, stream: Readable) => {
      ticket.streams.delete(stream);
      ticket.stoppedMs = Date.now();
    };

    // how the transfer ends: Docket says, the link that asked for it goes (Docket restarted), or the bytes stop and
    // no word follows (cut off)
    const ending = (ticket: Ticket, asked: LinkClient | undefined) =>
      Effect.raceFirst(
        Deferred.await(ticket.done),
        Effect.gen(function* watching() {
          let bytes = -1;
          let movedMs = 0;
          for (;;) {
            yield* Effect.sleep(Math.min(200, quiet));
            const gone = link.client() !== asked;
            if (ticket.streams.size) {
              const now = [...ticket.streams.values()].reduce((sum, moved) => sum + moved(), 0);
              if (now !== bytes) [bytes, movedMs] = [now, Date.now()];
              // a link that blipped leaves a moving transfer be; one whose close never arrives stops moving
              if (!gone || Date.now() - movedMs < quiet) continue;
            }
            if (gone) return yield* new BuildsFailed({ message: 'Docket restarted during the transfer: run it again' });
            if (ticket.stoppedMs && Date.now() - ticket.stoppedMs >= quiet)
              return yield* new BuildsFailed({ message: 'the transfer was cut off: run it again' });
          }
        }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: TRANSFER_MS,
          orElse: () => Effect.fail(new BuildsFailed({ message: 'the transfer took too long: run it again' })),
        }),
        Effect.filterOrFail(
          (r) => r.ok,
          (r) => new BuildsFailed({ message: r.error }),
        ),
      );

    const settle = (ticket: Ticket, result: DoorResult) => Effect.asVoid(Deferred.succeed(ticket.done, result));

    return {
      get: (input) =>
        Effect.gen(function* get() {
          if (yield* files.isDir(input.out)) return yield* new BuildsFailed({ message: `${input.out} is a folder` });
          return yield* ticketed(input.out, undefined, (id, ticket) =>
            Effect.gen(function* fetching() {
              const asked = link.client();
              const looked = yield* call((c) =>
                c.buildGet({ repo: input.repo, key: input.key, claim: input.claim, holder: input.holder, ticket: id }),
              );
              if (looked.state === 'found') yield* ending(ticket, asked);
              return looked;
            }),
          );
        }),
      put: (input) =>
        Effect.gen(function* put() {
          const digest = yield* files.digest(input.file);
          return yield* ticketed(input.file, digest, (id, ticket) =>
            Effect.gen(function* handing() {
              const asked = link.client();
              const offered = yield* call((c) =>
                c.buildPut({
                  repo: input.repo,
                  key: input.key,
                  name: buildFileName(input.file),
                  note: input.note,
                  ticket: id,
                  ...digest,
                }),
              );
              if (offered.state !== 'wanted') return offered;
              const result = yield* ending(ticket, asked);
              return { state: result.state };
            }),
          );
        }),
      release: (input) => call((c) => c.buildRelease(input)),
      drop: (input) => call((c) => c.buildDrop(input)),
      list: call((c) => c.buildList({})),
      source: (id) =>
        Effect.gen(function* source() {
          const ticket = tickets.get(id);
          if (!ticket?.digest) return undefined;
          const stream = yield* files.reader(ticket.path).pipe(Effect.orElseSucceed(() => undefined));
          if (!stream) return undefined;
          ticket.streams.set(stream, () => stream.bytesRead);
          stream.once('close', () => {
            closed(ticket, stream);
          });
          return { ...ticket.digest, stream };
        }),
      sink: (id, from, digest) =>
        Effect.gen(function* sink() {
          const ticket = tickets.get(id);
          if (!ticket || ticket.digest) return undefined;
          const part = `${ticket.path}.${id.slice(0, 8)}.part`;
          let arrived = 0;
          ticket.streams.set(from, () => arrived);
          const moved = (bytes: number) => (arrived = bytes);
          const result = yield* files.receive(from, part, { ...digest, moved }).pipe(
            Effect.andThen(files.move(part, ticket.path)),
            Effect.match({
              onSuccess: (): DoorResult => ({ ok: true, error: '', state: 'stored' }),
              onFailure: (error): DoorResult => ({ ok: false, error: error.message, state: 'stored' }),
            }),
            Effect.ensuring(
              Effect.gen(function* after() {
                closed(ticket, from);
                yield* files.remove(part);
              }),
            ),
          );
          yield* settle(ticket, result);
          return result;
        }),
      outcome: (id, result) =>
        Effect.suspend(() => {
          const ticket = tickets.get(id);
          return ticket ? settle(ticket, result) : Effect.void;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(BuildsFilesClient.layer));
}
