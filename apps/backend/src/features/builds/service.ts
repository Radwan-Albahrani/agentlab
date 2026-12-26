// Shared builds at Docket: whose build an agent may have ([builds] share), who is building a missing one, the first
// hand-in of a key that wins, and the cleaning that keeps them within their size. The person is the owner of the agent
// Docket dialled, never anything the agent says; what one person's agent learns of another's is only what "everyone"
// allows for the very key it already has.
import { randomBytes } from 'node:crypto';
import { BUILD_CLAIM_MS, BUILD_UNUSED_MS, buildFileName, buildNote } from '@agentlab/core/build-rules';
import type { Build, buildCalls, DoorResult, Looked } from '@agentlab/core/builds';
import type { Input, Output } from '@agentlab/core/rpc';
import { emailKey } from '@agentlab/core/person-rules';
import { bytesText } from '@agentlab/core/size-rules';
import { caps } from '@agentlab/core/storage';
import { sizeBytes } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { Runner } from '@/core/runner.ts';
import { Transaction } from '@/core/transaction.ts';
import { BuildsRefused } from './errors.ts';
import { BuildsFilesClient } from './files.client.ts';
import { BuildsRepository, type BuildRow } from './repository.ts';
import { BuildsTransferClient } from './transfer.client.ts';
import { BuildsOptions } from './utils/options.ts';
import { slotsOf } from './utils/slots.ts';

type In<K extends keyof typeof buildCalls> = Input<(typeof buildCalls)[K]>;
type Out<K extends keyof typeof buildCalls> = Output<(typeof buildCalls)[K]>;
const TRANSFERS = 2; // files moving at once, so Docket's other work keeps its share

export class BuildsService extends Context.Service<
  BuildsService,
  {
    // what the agent may have of this key; found: the file is on its way to the ticket
    readonly get: (agent: string, input: In<'buildGet'>) => Effect.Effect<Looked, BuildsRefused>;
    // wanted: the file is fetched from the ticket, and the agent told there how it went
    readonly put: (agent: string, input: In<'buildPut'>) => Effect.Effect<Out<'buildPut'>, BuildsRefused>;
    readonly release: (agent: string, input: In<'buildRelease'>) => Effect.Effect<Out<'buildRelease'>, BuildsRefused>;
    readonly drop: (agent: string, input: In<'buildDrop'>) => Effect.Effect<Out<'buildDrop'>, BuildsRefused>;
    readonly list: (agent: string) => Effect.Effect<Out<'buildList'>, BuildsRefused>;
    // drops what is too old, then the least recently used until `room` more bytes fit
    readonly clean: (room?: number) => Effect.Effect<void>;
    // at start: leftovers of cut transfers and rows without their file
    readonly start: Effect.Effect<void>;
    // cuts the transfers going on
    readonly close: Effect.Effect<void>;
  }
>()('agentlab/builds/BuildsService', {
  make: Effect.gen(function* make() {
    const { cluster, now, log } = yield* DocketBase;
    const repo = yield* BuildsRepository;
    const tx = yield* Transaction;
    const files = yield* BuildsFilesClient;
    const agents = yield* BuildsTransferClient;
    const opts = yield* BuildsOptions;
    const run = yield* Runner;
    const slot = slotsOf(opts.transfers ?? TRANSFERS);
    const busy = new Map<string, number>(); // files being sent: never cleaned
    const going = new Set<() => void>(); // cancels, for close
    let arriving = 0; // bytes of the files on their way in

    const share = () => cluster().builds.share;
    const maxFile = () => sizeBytes(cluster().builds.max_file);
    const maxSize = () =>
      cluster().builds.max_size
        ? sizeBytes(cluster().builds.max_size)
        : caps(sizeBytes(cluster().storage.budget || '100g')).builds;
    const at = (file: string) => files.path(opts.dir, file);
    const told = opts.full;
    const full = (bytes: number) => (told ? Effect.sync(() => told(bytes)) : files.full(opts.dir, bytes));

    const ownerOf = (agent: string) =>
      Effect.suspend(() => {
        const found = cluster().agents.find((a) => a.id === agent);
        return found
          ? Effect.succeed(emailKey(found.owner))
          : Effect.fail(new BuildsRefused({ status: 403, message: `${agent} is not an agent of this cluster` }));
      });

    const forget = (row: BuildRow) => Effect.andThen(repo.remove(row), files.remove(at(row.file)));

    const clean = (room = 0): Effect.Effect<void> =>
      Effect.gen(function* cleaning() {
        yield* repo.expire(now() - BUILD_CLAIM_MS);
        let total = yield* repo.total();
        for (const row of yield* repo.all()) {
          const old = row.usedMs < now() - BUILD_UNUSED_MS;
          if (busy.has(row.file) || (!old && total + room <= maxSize())) continue;
          yield* forget(row);
          total -= row.size;
        }
      });

    // runs on after its call has answered, a transfer's slot at a time
    const later = (work: Effect.Effect<void>) =>
      Effect.sync(() => {
        const cut = new AbortController();
        const cancel = () => {
          cut.abort();
        };
        going.add(cancel);
        void slot(() => run.promise(work, { signal: cut.signal }), cut.signal)
          .catch(() => undefined) // cut by close
          .finally(() => going.delete(cancel));
      });

    // our file to the agent; a failure is logged and said, never with what was asked for
    const send = (agent: string, ticket: string, row: BuildRow) =>
      agents.push(agent, ticket, at(row.file), row).pipe(
        Effect.catch((error) =>
          Effect.andThen(
            Effect.sync(() => {
              log.warn(`a shared build did not reach ${agent}: ${error.message}`);
            }),
            Effect.ignore(agents.tell(agent, ticket, { ok: false, error: error.message, state: 'stored' })),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            const left = (busy.get(row.file) ?? 1) - 1;
            if (left) busy.set(row.file, left);
            else busy.delete(row.file);
          }),
        ),
      );

    // the agent's file into the store, then the agent told how it went
    const take = (agent: string, owner: string, input: In<'buildPut'>) => {
      const file = randomBytes(16).toString('hex');
      const part = at(`${file}.part`);
      const tell = (result: Omit<DoorResult, 'error'> & { error?: string }) =>
        Effect.ignore(agents.tell(agent, input.ticket, { error: '', ...result }));
      const stored = Effect.gen(function* storing() {
        if (yield* repo.own(owner, input)) return yield* tell({ ok: true, state: 'exists' });
        arriving += input.size;
        yield* Effect.ensuring(
          Effect.gen(function* arrive() {
            yield* clean(arriving);
            yield* agents.pull(agent, input.ticket, part, input);
            yield* files.move(part, at(file));
          }),
          Effect.sync(() => {
            arriving -= input.size;
          }),
        );
        const added = yield* repo.add({
          owner,
          repo: input.repo,
          key: input.key,
          file,
          name: buildFileName(input.name),
          size: input.size,
          sha256: input.sha256,
          agent,
          note: buildNote(input.note),
          madeMs: now(),
          usedMs: now(),
        });
        yield* repo.dropClaim(owner, input);
        if (!added) yield* files.remove(at(file));
        yield* clean();
        yield* tell({ ok: true, state: added ? 'stored' : 'exists' });
      });
      return stored.pipe(
        Effect.catch((error) =>
          Effect.gen(function* refused() {
            yield* files.remove(part);
            log.warn(`a shared build from ${agent} was not stored: ${error.message}`);
            yield* tell({ ok: false, error: error.message, state: 'stored' });
          }),
        ),
        // a fault of ours: the agent is told too, or it would wait for the transfer's timeout
        Effect.catchDefect((defect) =>
          Effect.gen(function* failed() {
            yield* files.remove(part);
            log.error(`storing a shared build from ${agent} failed:`, defect);
            yield* tell({ ok: false, error: 'agentlab could not store it: build it yourself', state: 'stored' });
          }),
        ),
      );
    };

    // found, being built (by whom), or missing and, when asked, now the asker's to build
    const look = (agent: string, owner: string, input: In<'buildGet'>) =>
      tx.atomic(
        Effect.gen(function* looking() {
          const everyone = share() === 'everyone';
          const row = (yield* repo.own(owner, input)) ?? (everyone ? yield* repo.others(owner, input) : undefined);
          if (row) {
            if (yield* files.has(at(row.file))) return { row };
            yield* repo.remove(row); // its file is gone (a restored database): not there
          }
          const after = now() - BUILD_CLAIM_MS;
          const mine = yield* repo.claim(owner, input, after);
          const claim = mine ?? (everyone ? yield* repo.otherClaim(owner, input, after) : undefined);
          const own = claim?.agent === agent && claim.holder === input.holder;
          if (claim && !own) {
            const who = claim.owner === owner ? { agent: claim.agent } : { person: claim.owner };
            return { looked: { state: 'building', claimed: false, sinceMs: claim.sinceMs, ...who } as const };
          }
          if (input.claim && !own)
            yield* repo.setClaim({
              owner,
              repo: input.repo,
              key: input.key,
              agent,
              holder: input.holder,
              sinceMs: now(),
            });
          return { looked: { state: 'missing', claimed: input.claim || Boolean(own) } as const };
        }),
      );

    return {
      get: (agent, input) =>
        Effect.gen(function* get() {
          const owner = yield* ownerOf(agent);
          if (share() === 'off') return { state: 'off', claimed: false } as const;
          const found = yield* look(agent, owner, input);
          if (!found.row) return found.looked;
          const row = found.row;
          yield* repo.touch(row, now());
          busy.set(row.file, (busy.get(row.file) ?? 0) + 1);
          yield* later(send(agent, input.ticket, row));
          return {
            state: 'found',
            claimed: false,
            name: row.name,
            size: row.size,
            sha256: row.sha256,
            note: row.note,
            sinceMs: row.madeMs,
            ...(row.owner === owner ? { agent: row.agent } : { person: row.owner }),
          } as const;
        }),
      put: (agent, input) =>
        Effect.gen(function* put() {
          const owner = yield* ownerOf(agent);
          if (share() === 'off') return { state: 'off' } as const;
          const limit = Math.min(maxFile(), maxSize());
          if (input.size > limit)
            return yield* new BuildsRefused({
              status: 413,
              message: `this file is ${bytesText(input.size)}, and a shared build may be ${bytesText(limit)} at most`,
            });
          if (yield* repo.own(owner, input)) {
            yield* repo.dropClaim(owner, input);
            return { state: 'exists' } as const;
          }
          if (yield* full(input.size + arriving))
            return yield* new BuildsRefused({
              status: 507,
              message: 'the disk is too full to take a new build: free some space first',
            });
          yield* later(take(agent, owner, input));
          return { state: 'wanted' } as const;
        }),
      release: (agent, input) =>
        Effect.gen(function* release() {
          const owner = yield* ownerOf(agent);
          if (share() === 'off') return { state: 'off', found: false } as const;
          return { state: 'done', found: yield* repo.dropClaim(owner, input, agent) } as const;
        }),
      drop: (agent, input) =>
        Effect.gen(function* drop() {
          const owner = yield* ownerOf(agent);
          if (share() === 'off') return { state: 'off', found: false } as const;
          const row = yield* repo.own(owner, input);
          if (row) yield* forget(row);
          return { state: 'done', found: Boolean(row) } as const;
        }),
      list: (agent) =>
        Effect.gen(function* list() {
          const owner = yield* ownerOf(agent);
          if (share() === 'off') return { state: 'off', builds: [] } as const;
          const builds: Build[] = (yield* repo.list(owner)).map(
            ({ owner: _o, file: _f, sha256: _s, ...build }) => build,
          );
          return { state: 'done', builds } as const;
        }),
      clean,
      start: Effect.gen(function* start() {
        const names = new Set(yield* files.folder(opts.dir));
        const rows = yield* repo.all();
        const kept = new Set(rows.map((r) => r.file));
        for (const name of names) if (!kept.has(name)) yield* files.remove(at(name));
        for (const row of rows) if (!names.has(row.file)) yield* repo.remove(row);
        yield* clean();
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            log.error(`shared builds: ${error.message}`);
          }),
        ),
      ),
      close: Effect.sync(() => {
        for (const cancel of going) cancel();
        going.clear();
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(BuildsRepository.layer, BuildsFilesClient.layer, BuildsTransferClient.layer)),
  );
}
