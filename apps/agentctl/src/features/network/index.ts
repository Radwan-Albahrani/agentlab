// How people reach the agents through Cloudflare (the tunnel, DNS or hostname routes, Access, Gateway, private HTTPS), the
// hosts file, and the machine's short name (command.ts: main.ts imports it by path, apply imports this index).
import { Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Failed, Util, type Json, type Plan, type Sleep } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { NetworkAccessService } from './access.service.ts';
import { NetworkApiService } from './api.service.ts';
import { NetworkChecksService } from './checks.service.ts';
import { NetworkClientService } from './client.service.ts';
import { ApiError, HttpsNotReady } from './errors.ts';
import { NetworkGateService } from './gate.service.ts';
import { NetworkGatewayService } from './gateway.service.ts';
import { NetworkHostsService } from './hosts.service.ts';
import { NetworkHttpsService } from './https.service.ts';
import { NetworkPermissionsService } from './permissions.service.ts';
import { NetworkProbeService } from './probe.service.ts';
import { NetworkSetupService } from './setup.service.ts';
import { NetworkTunnelService } from './tunnel.service.ts';
import * as hostsUtils from './utils/hostsfile.ts';
import { neededPermissions, PERMISSIONS } from './utils/permissions.ts';
import type { Fact as Facts, Fetch, PermissionKey } from './utils/types.ts';

// every service of the feature, each wired to those it needs (left to provide: Util)
const leaves = Layer.mergeAll(
  NetworkApiService.layer,
  NetworkGateService.layer,
  NetworkProbeService.layer,
  NetworkHostsService.layer,
);
const withHttps = NetworkHttpsService.layer.pipe(Layer.provideMerge(leaves));
const withAccess = NetworkAccessService.layer.pipe(Layer.provideMerge(withHttps));
const withParts = Layer.mergeAll(
  NetworkTunnelService.layer,
  NetworkGatewayService.layer,
  NetworkClientService.layer,
  NetworkPermissionsService.layer,
).pipe(Layer.provideMerge(withAccess));
const withChecks = NetworkChecksService.layer.pipe(Layer.provideMerge(withParts));
export const NetworkLayer = NetworkSetupService.layer.pipe(Layer.provideMerge(withChecks));

export { NetworkAccessService, type NetworkAccess, type People } from './access.service.ts';
export { NetworkApiService, type NetworkApi } from './api.service.ts';
export { NetworkChecksService, type NetworkChecks } from './checks.service.ts';
export { NetworkClientService, type NetworkClient } from './client.service.ts';
export { ApiError, HttpsNotReady } from './errors.ts';
export { NetworkGateService, type NetworkGate } from './gate.service.ts';
export { NetworkGatewayService, type NetworkGateway } from './gateway.service.ts';
export { NetworkHostsService, type NetworkHosts } from './hosts.service.ts';
export { NetworkHttpsService, type NetworkHttps } from './https.service.ts';
export { HTTPS, httpsState, type HttpsFacts, type HttpsState } from './machine.ts';
export { NetworkPermissionsService, type NetworkPermissions } from './permissions.service.ts';
export { NetworkProbeService, type NetworkProbe } from './probe.service.ts';
export { NetworkSetupService, type NetworkSetup } from './setup.service.ts';
export { NetworkTunnelService, type NetworkTunnel } from './tunnel.service.ts';
export type { Cloud, CloudflareApi } from './utils/cloud.ts';
export { privateHosts } from './utils/names.ts';
export { neededPermissions, PERMISSIONS, refused } from './utils/permissions.ts';
export { loginMethods, REAUTH } from './utils/reauth.ts';
export type { Fact, Fetch, Method, PermissionKey } from './utils/types.ts';
export { API } from './utils/types.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = NetworkLayer.pipe(Layer.provide(Util.layer));

const services = Effect.gen(function* making() {
  return {
    api: yield* NetworkApiService,
    gate: yield* NetworkGateService,
    hosts: yield* NetworkHostsService,
    permissions: yield* NetworkPermissionsService,
    checks: yield* NetworkChecksService,
    setup: yield* NetworkSetupService,
  };
});

let built: Effect.Success<typeof services> | undefined;

// The services over the live core, made on first use (apply imports this feature).
const network = (): Effect.Success<typeof services> => {
  built ??= edge.sync(services.pipe(Effect.provide(live)));
  return built;
};

// a refused Cloudflare call is the Failed the code that is not on Effect yet always caught
const plain = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, Exclude<E, ApiError> | Failed> =>
  Effect.mapError(effect, (error) => (error instanceof ApiError ? new Failed(error.message) : error)) as Effect.Effect<
    A,
    Exclude<E, ApiError> | Failed
  >;

export const cloudflare = {
  PERMISSIONS,
  neededPermissions,
  HttpsNotReady,
  configured: (cfg: Cluster): boolean => edge.sync(network().api.configured(cfg)),
  gateSecret: (cfg: Cluster, name: string): string => edge.sync(network().gate.secret(cfg, name)),
  saveGateSecret: (cfg: Cluster, name: string, value: string): boolean =>
    edge.sync(network().gate.save(cfg, name, value)),
  setup: (cfg: Cluster, plan: Plan, configPath: string, fetcher?: Fetch, readdIdp = false): Promise<void> =>
    edge.promise(plain(network().setup.setup(cfg, plan, configPath, fetcher, readdIdp))),
  finishHttps: (cfg: Cluster, plan: Plan, fetcher?: Fetch, wait?: number, sleep?: Sleep): Promise<void> =>
    edge.promise(plain(network().setup.finishHttps(cfg, plan, fetcher, wait, sleep))),
  syncPeople: (cfg: Cluster, plan: Plan, fetcher?: Fetch): Promise<void> =>
    edge.promise(plain(network().setup.syncPeople(cfg, plan, fetcher))),
  probeToken: (cfg: Cluster, fetcher?: Fetch): Promise<[PermissionKey, boolean][] | null> =>
    edge.promise(plain(network().permissions.probe(cfg, fetcher))),
  clientOnlyChecks: (cfg: Cluster, fetcher?: Fetch): Promise<Facts[]> =>
    edge.promise(plain(network().checks.clientOnly(cfg, fetcher))),
  identityProviders: (cfg: Cluster, fetcher?: Fetch): Promise<Json[]> =>
    edge.promise(plain(network().setup.identityProviders(cfg, fetcher))),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `cloudflare` namespace held, beside the object
export declare namespace cloudflare {
  type Fact = Facts;
}

export const hostsfile = {
  ...hostsUtils,
  ensure: (names: readonly string[], plan: Plan, path?: string): Promise<void> =>
    edge.promise(network().hosts.ensure(names, plan, path)),
};
