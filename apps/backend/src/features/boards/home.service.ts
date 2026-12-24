// New boards, and each person's agents' board (private): made the first time something needs it (they open Docket, or
// their agent files what it found), so work has a place to show without anyone setting one up.
import type { BoardKind } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { Transaction } from '@/core/transaction.ts';
import { newId } from '@/core/utils/ids.ts';
import { oneLine } from '@agentlab/core/text-rules';
import { BoardsAccessService } from './access.service.ts';
import { BoardsPeopleService } from './people.service.ts';
import { BoardsRepository, type NewStatus } from './repository.ts';
import { BoardsService } from './service.ts';
import { homeKey, newBoard } from './utils/board.ts';
import { DEFAULT_STATUSES } from './utils/statuses.ts';
import type { BoardRow } from './utils/types.ts';

const AGENTS_NAME = 'Agents';

export class BoardsHomeService extends Context.Service<
  BoardsHomeService,
  {
    // a new board with the default statuses, its maker's (a private one with their agents on it); its key is free
    readonly make: (email: string, kind: BoardKind, key: string, name: string) => Effect.Effect<BoardRow>;
    // the person's agents' board that is not archived, made when they have none
    readonly homeOf: (email: string) => Effect.Effect<BoardRow>;
    // a person of the cluster who never had one (archiving it is their choice) gets theirs
    readonly ensure: (email: string) => Effect.Effect<void>;
  }
>()('agentlab/boards/BoardsHomeService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const people = yield* BoardsPeopleService;
    const repo = yield* BoardsRepository;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const tx = yield* Transaction;

    const makeBoard = (email: string, kind: BoardKind, key: string, name: string, forAgents = false) =>
      Effect.gen(function* makeBoard() {
        const id = newId();
        const row = { ...newBoard(id, kind, key, oneLine(name), email, now()), agents: forAgents };
        const agents = kind === 'team' ? [] : yield* access.agentsOf(email);
        const statuses: NewStatus[] = DEFAULT_STATUSES.map((s, n) => ({
          id: newId(),
          board: id,
          ...s,
          position: n,
          linear: '',
        }));
        yield* repo.create(row, kind === 'team' ? email : null, agents, statuses);
        return row;
      });

    const makeHome = (email: string) =>
      Effect.gen(function* makeHome() {
        const name = (yield* people.person(email))?.name ?? '';
        for (let n = 1; ; n++) {
          const key = homeKey(name || email, n);
          if (!(yield* boards.find(key))) return yield* makeBoard(email, 'private', key, AGENTS_NAME, true);
        }
      });

    const flagged = (email: string, archived?: boolean) =>
      Effect.map(boards.all(archived), (rows) => rows.find((b) => b.agents && b.owner === email));

    // each looks and makes in one transaction, so two calls at once make one board
    return {
      make: (email, kind, key, name) => makeBoard(email, kind, key, name),
      homeOf: (email) =>
        tx.atomic(
          Effect.gen(function* homeOf() {
            return (yield* flagged(email, false)) ?? (yield* makeHome(email));
          }),
        ),
      ensure: (email) =>
        tx.atomic(
          Effect.gen(function* ensure() {
            if ((yield* flagged(email)) || !(yield* people.inCluster(email))) return;
            yield* makeHome(email);
          }),
        ),
    } satisfies BoardsHomeService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(BoardsAccessService.layer, BoardsService.layer, BoardsRepository.layer)),
  );
}
