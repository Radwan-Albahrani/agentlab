// Checking a caller's key against the key file an agentctl render wrote.
import { sameKey } from '@agentlab/platform/auth';
import { readText } from '@agentlab/platform/files';
import { Context, Effect, Layer } from 'effect';

export interface KeyApi {
  // whether `given` is the key in `file`, compared in constant time; no key file (or an empty one) lets nobody in
  matches(file: string, given: string): Effect.Effect<boolean>;
}

export class Key extends Context.Service<Key, KeyApi>()('agentlab/Key') {
  static make(): KeyApi {
    return { matches: (file, given) => Effect.sync(() => sameKey(given, (readText(file) ?? '').trim())) };
  }

  static layer: Layer.Layer<Key> = Layer.sync(Key, () => Key.make());
}

const key = Key.make();

export const keyMatches = (file: string, given: string): boolean => Effect.runSync(key.matches(file, given));
