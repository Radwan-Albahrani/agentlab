// Nightly backups and their restore. main.ts calls them through the `backup` facade below.
import { Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { Util } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { StacksLayer } from '@/features/stacks/index.ts';
import { BackupsCopyService, type BackupsCopy } from './copy.service.ts';
import { BackupsRunService, type BackupsRun } from './run.service.ts';
import { BackupsSetsService, type BackupsSets } from './sets.service.ts';
import { BackupsSqliteService } from './sqlite.service.ts';
import { BackupsVacuumService } from './vacuum.service.ts';
import * as backupUtils from './utils/backup.ts';

const services = Layer.mergeAll(BackupsSetsService.layer, BackupsCopyService.layer).pipe(
  Layer.provideMerge(BackupsVacuumService.layer.pipe(Layer.provideMerge(BackupsSqliteService.layer))),
);

// The backups' services; need the core and the stacks.
export const BackupsLayer = BackupsRunService.layer.pipe(Layer.provideMerge(services));

export { BackupsCopyService, type BackupsCopy } from './copy.service.ts';
export { BackupsRunService, type BackupsRun } from './run.service.ts';
export { BackupsSetsService, type BackupsSets } from './sets.service.ts';
export { BackupsSqliteService, type BackupsSqlite } from './sqlite.service.ts';
export { BackupsVacuumService, type BackupsVacuum } from './vacuum.service.ts';
export type { Backup, Capped, Done } from './utils/backup.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = BackupsLayer.pipe(
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(Layer.mergeAll(Steps.layer, Treehash.layer).pipe(Layer.provideMerge(Util.layer))),
);

interface Made {
  run: BackupsRun;
  copy: BackupsCopy;
  sets: BackupsSets;
}

let built: Made | undefined;

// The services over the live core, made on first use.
const made = (): Made => {
  built ??= edge.sync(
    Effect.gen(function* making() {
      return { run: yield* BackupsRunService, copy: yield* BackupsCopyService, sets: yield* BackupsSetsService };
    }).pipe(Effect.provide(live)),
  );
  return built;
};

export const backup = {
  ...backupUtils,
  setSizes: (cfg: Cluster): [string, number][] => edge.sync(made().sets.setSizes(cfg)),
  capBackups: (cfg: Cluster, cap?: number): backupUtils.Capped => edge.sync(made().sets.capBackups(cfg, cap)),
  prune: (cfg: Cluster, today?: Date): string[] => edge.sync(made().sets.prune(cfg, today)),
  listing: (cfg: Cluster): backupUtils.Backup[] => edge.sync(made().sets.listing(cfg)),
  databases: (base: string, sub?: string): string[] => edge.sync(made().copy.databases(base, sub)),
  copyDb: (base: string, rel: string, dst: string, busyS?: number): void => {
    edge.sync(made().copy.copyDb(base, rel, dst, busyS));
  },
  putBack: (agentPath: string, rel: string, src: string): void => {
    edge.sync(made().copy.putBack(agentPath, rel, src));
  },
  putBackQueue: (agentPath: string, dump: string, date: string): void => {
    edge.sync(made().copy.putBackQueue(agentPath, dump, date));
  },
  queueAuth: (cfg: Cluster, name: string) => edge.sync(made().copy.queueAuth(cfg, name)),
  runBackup: (cfg: Cluster, configPath: string, today?: Date): Promise<backupUtils.Done> =>
    edge.promise(made().run.runBackup(cfg, configPath, today)),
  restore: (cfg: Cluster, date: string, agentId: string, yes?: boolean): Promise<{ restored: string[] }> =>
    edge.promise(made().run.restore(cfg, date, agentId, yes)),
};
