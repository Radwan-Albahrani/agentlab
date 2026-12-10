// What the companions keep of their template updates (<data>/rendered/companions-template.json) and each companion's own
// status.json.
import { Context, Effect, Layer } from 'effect';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster, CompanionCfg } from '@/core/config.ts';
import { isObject, Util, type Json, type UtilApi } from '@/core/util.ts';
import { withAgentFolder } from '@/features/agents/index.ts';
import { render } from '@/features/stacks/index.ts';
import { oldStatePath, statePath, summaryOf, type Result } from './utils/template.ts';

// The code that is not on Effect yet, which the records read through (a test hands its own).
export interface CompanionsStateLegacy {
  withAgentFolder: typeof withAgentFolder;
}

export interface CompanionsState {
  // every companion's last template update, as the state file has it
  records(cfg: Cluster): Effect.Effect<Json>;
  // the record agentctl kept in state/ and the copy it wrote into each companion's folder before the hub read it from
  // rendered/: the first is moved there, the copies removed
  foldRecords(cfg: Cluster): Effect.Effect<void>;
  save(cfg: Cluster, results: Record<string, Result>): Effect.Effect<void>;
  // short status lines for companions whose template isn't simply up to date
  summary(cfg: Cluster): Effect.Effect<string[]>;
  // the companion's status.json, read without following symlinks; null when unreadable
  status(cfg: Cluster, comp: CompanionCfg): Effect.Effect<Json | null>;
}

export class CompanionsStateService extends Context.Service<CompanionsStateService, CompanionsState>()(
  'agentlab/companions/CompanionsStateService',
) {
  static make(util: UtilApi, outside: CompanionsStateLegacy): CompanionsState {
    const records = (cfg: Cluster): Effect.Effect<Json> => util.loadObject(statePath(cfg));

    return {
      records,
      foldRecords: (cfg) =>
        Effect.gen(function* folding() {
          const old = oldStatePath(cfg);
          if (!(yield* util.exists(statePath(cfg))) && (yield* util.exists(old))) {
            yield* util.writeJson(statePath(cfg), yield* util.loadObject(old), 2);
          }
          yield* Effect.sync(() => {
            rmSync(old, { force: true });
          });
          const companions = join(cfg.data, 'companions');
          for (const comp of cfg.companions) {
            if (!(yield* util.isDir(join(companions, comp.name)))) continue;
            yield* Effect.sync(() => {
              try {
                outside.withAgentFolder(companions, comp.name, false, (f) => {
                  f.remove('template.json');
                });
              } catch {
                // its folder went away or is not a plain folder: nothing of ours to remove
              }
            });
          }
        }),
      save: (cfg, results) => util.writeJson(statePath(cfg), results, 2),
      summary: (cfg) => Effect.map(records(cfg), summaryOf),
      status: (cfg, comp) =>
        Effect.sync(() => {
          const agent = render.agentOf(cfg, comp);
          try {
            const got = outside.withAgentFolder(`${agent.path}/workspace`, `.companion/${comp.name}`, false, (f) =>
              f.readJson('status.json'),
            );
            return isObject(got) ? got : null;
          } catch {
            return null;
          }
        }),
    };
  }

  static layer: Layer.Layer<CompanionsStateService, never, Util> = Layer.effect(
    CompanionsStateService,
    Effect.gen(function* made() {
      return CompanionsStateService.of(CompanionsStateService.make(yield* Util, { withAgentFolder }));
    }),
  );
}
