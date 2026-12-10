// The code index in each place a coding agent runs (the agent image, each agent's container, the host agent).
import { Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { Util, type Sleep } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { StacksLayer, type Checks } from '@/features/stacks/index.ts';
import { CodeIndexProbeService } from './probe.service.ts';
import { CodeIndexService, type CodeIndex } from './service.ts';
import * as codeindexUtils from './utils/codeindex.ts';

// The code index services; need the core and the stacks.
export const CodeIndexLayer = CodeIndexService.layer.pipe(Layer.provideMerge(CodeIndexProbeService.layer));

export { CodeIndexProbeService, type CodeIndexProbe } from './probe.service.ts';
export { CodeIndexService, type CodeIndex, type SurveyOptions } from './service.ts';
export type { Place, Report, Seen, Verdict } from './utils/codeindex.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = CodeIndexLayer.pipe(
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(Layer.mergeAll(Steps.layer, Treehash.layer).pipe(Layer.provideMerge(Util.layer))),
);

let built: CodeIndex | undefined;

// The service over the live core, made on first use.
const service = (): CodeIndex => {
  built ??= edge.sync(
    Effect.gen(function* making() {
      return yield* CodeIndexService;
    }).pipe(Effect.provide(live)),
  );
  return built;
};

export interface LegacySurveyOptions {
  docker?: boolean;
  tries?: number;
  sleep?: Sleep;
}

export const codeindex = {
  RETRY_S: codeindexUtils.RETRY_S,
  indexOf: codeindexUtils.indexOf,
  judge: codeindexUtils.judge,
  report: codeindexUtils.report,
  survey: (cfg: Cluster, opts: LegacySurveyOptions = {}): Promise<codeindexUtils.Place[]> => {
    const { sleep, ...rest } = opts;
    return edge.promise(
      service().survey(cfg, { ...rest, ...(sleep ? { sleep: (s) => Effect.promise(() => sleep(s)) } : {}) }),
    );
  },
  checks: (cfg: Cluster, c: Checks, docker: boolean): Promise<void> => edge.promise(service().checks(cfg, c, docker)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `codeindex` namespace held, beside the object
export declare namespace codeindex {
  type Place = codeindexUtils.Place;
  type Report = codeindexUtils.Report;
  type Seen = codeindexUtils.Seen;
  type Verdict = codeindexUtils.Verdict;
}
