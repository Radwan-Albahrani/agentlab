// New boards, and the private board every person has: made for them the first time something needs it (they open Docket, or
// their agent files what it found), so work has a place to show without anyone setting one up.
import type { BoardKind } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { newId } from '@/core/utils/ids.ts';
import { oneLine } from '@agentlab/core/text-rules';
import { BoardsAccessService } from './access.service.ts';
import { BoardsPeopleService } from './people.service.ts';
import { BoardsRepository, type NewStatus } from './repository.ts';
import { BoardsService } from './service.ts';
import { homeKey, newBoard } from './utils/board.ts';
import { DEFAULT_STATUSES } from './utils/statuses.ts';
import type { BoardRow } from './utils/types.ts';

const HOME_NAME = 'My board';

export class BoardsHomeService extends Context.Service<
  BoardsHomeService,
  {
    // a new board with the default statuses, its maker's (a private one with their agents on it); its key is free
    readonly make: (email: string, kind: BoardKind, key: string, name: string) => Effect.Effect<BoardRow>;
    // the person's own board that agents file on: their oldest private one that is not mirrored to Linear
    readonly homeOf: (email: string) => Effect.Effect<BoardRow>;
    // a person of the cluster with no private board (archived ones count) gets theirs
    readonly ensure: (email: string) => Effect.Effect<void>;
  }
>()('agentlab/boards/BoardsHomeService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const people = yield* BoardsPeopleService;
    const repo = yield* BoardsRepository;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;

    const makeBoard = (email: string, kind: BoardKind, key: string, name: string) =>
      Effect.gen(function* makeBoard() {
        const id = newId();
        const row = newBoard(id, kind, key, oneLine(name), email, now());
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
          if (!(yield* boards.find(key))) return yield* makeBoard(email, 'private', key, HOME_NAME);
        }
      });

    const own = (email: string, archived?: boolean) =>
      Effect.map(boards.all(archived), (rows) => rows.filter((b) => b.kind === 'private' && b.owner === email));

    return {
      make: makeBoard,
      homeOf: (email) =>
        Effect.gen(function* homeOf() {
          const mine = (yield* own(email, false)).filter((b) => !b.linear.on);
          return mine.toSorted((a, b) => a.created - b.created)[0] ?? (yield* makeHome(email));
        }),
      ensure: (email) =>
        Effect.gen(function* ensure() {
          if ((yield* own(email)).length || !(yield* people.inCluster(email))) return;
          yield* makeHome(email);
        }),
    } satisfies BoardsHomeService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(BoardsAccessService.layer, BoardsService.layer, BoardsRepository.layer)),
  );
}
