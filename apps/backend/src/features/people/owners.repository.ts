// The people hub.db's rows are about: a person is added the first time a row of theirs is written.
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '../../utils/base.ts';
import { ensurePerson } from './utils/owners.ts';

export interface RowOwnersStore {
  ensure(email: string): void;
}

export class RowOwnersRepository extends Context.Service<RowOwnersRepository, RowOwnersStore>()(
  'hub/RowOwnersRepository',
) {
  static readonly layer = Layer.effect(
    RowOwnersRepository,
    Effect.map(HubBase, ({ db }) => ({
      ensure: (email) => {
        ensurePerson(db, email);
      },
    })),
  );
}
