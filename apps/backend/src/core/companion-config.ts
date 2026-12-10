// What the features that run inside a companion reach of the process (entry/companion/config.ts: its name, settings, owner,
// folders and event log). The companion registers it when it starts (`useCompanionConfig`), so loading such a feature in
// another service (the hub reads the polls' table, the agent's Accounts and its `watch` command load the watches) never
// opens the companion's files or database. Each handle reads the registered module when it is used, so a module's spy or
// reload is seen at once. `CompanionConfig` is the service that holds the registered module.
import { Context, Layer } from 'effect';
import type * as Config from '../entry/companion/config.ts';

export type CompanionConfigApi = typeof Config;

export class CompanionConfig extends Context.Service<CompanionConfig, CompanionConfigApi>()(
  'agentlab/CompanionConfig',
) {
  static make(config: CompanionConfigApi): CompanionConfigApi {
    return config;
  }

  static layer(config: CompanionConfigApi): Layer.Layer<CompanionConfig> {
    return Layer.succeed(CompanionConfig, CompanionConfig.make(config));
  }
}

let registered: CompanionConfigApi | undefined;

export function useCompanionConfig(config: CompanionConfigApi): void {
  registered = CompanionConfig.make(config);
}

function use(): CompanionConfigApi {
  if (!registered) throw new Error('the companion is not started: it registers its config at start');
  return registered;
}

function lazy<T extends object>(get: () => T): T {
  return new Proxy({} as T, {
    get: (_, name) => {
      const target = get();
      const value = Reflect.get(target, name) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    has: (_, name) => Reflect.has(get(), name),
  });
}

// The companion's constants by `config.NAME`, the rest by the names it has there.
export const config = lazy(use);
export const COMP = lazy(() => use().COMP);
export const log = lazy(() => use().log);
export const dryRun: typeof Config.dryRun = () => use().dryRun();
export const isOwner: typeof Config.isOwner = (uid) => use().isOwner(uid);
export const mode: typeof Config.mode = () => use().mode();
export const owner: typeof Config.owner = () => use().owner();
export const ownerIn: typeof Config.ownerIn = (app) => use().ownerIn(app);
export const publishChannel: typeof Config.publishChannel = () => use().publishChannel();
