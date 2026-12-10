// `agentctl secret`: the secrets this cluster uses and saving one from stdin.
import { Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Util } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { SecretsInputService } from './input.service.ts';
import { SecretsService, type Secrets } from './service.ts';
import { known, type SecretRow } from './utils/secret.ts';

// The secrets services; needs the core.
export const SecretsLayer = SecretsService.layer.pipe(Layer.provideMerge(SecretsInputService.layer));

export { SecretsInputService, type SecretsInput } from './input.service.ts';
export { SecretsService, type Secrets } from './service.ts';
export { known, unknownMessage, type SecretRow } from './utils/secret.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = SecretsLayer.pipe(Layer.provide(Util.layer));

let built: Secrets | undefined;

// The service over the live core, made on first use.
const secrets = (): Secrets => {
  built ??= edge.sync(
    Effect.gen(function* making() {
      return yield* SecretsService;
    }).pipe(Effect.provide(live)),
  );
  return built;
};

export const secret = {
  known,
  listing: (cfg: Cluster): SecretRow[] => edge.sync(secrets().listing(cfg)),
  setSecret: (cfg: Cluster, name: string): { name: string; path: string } => edge.sync(secrets().setSecret(cfg, name)),
};
