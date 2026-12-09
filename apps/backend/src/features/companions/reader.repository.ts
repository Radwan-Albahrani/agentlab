// A companion's companion.db, read-only for the hub (the companion writes it all the time): one reader per companion.
import { Context, Layer } from 'effect';
import { join } from 'node:path';
import { CompanionDb } from './utils/companion-db.ts';

export class CompanionReader extends Context.Service<
  CompanionReader,
  { readonly open: (folder: string) => CompanionDb } // a companion's data folder
>()('agentlab/companions/CompanionReader') {
  static readonly layer = Layer.succeed(
    CompanionReader,
    CompanionReader.of({ open: (folder) => new CompanionDb(join(folder, 'companion.db')) }),
  );
}
