// One run of the Cloudflare steps: the cluster, the account's API and the plan changes go through.
import type { Cluster } from '@/core/config.ts';
import type { Json, Plan } from '@/core/util.ts';
import type { Effect } from 'effect';
import type { ApiError } from '@/features/network/errors.ts';
import { s } from './json.ts';

// Reads only, by type: NetworkApi.write is the one way to change the account, so every change has its line.
export interface CloudflareApi {
  readonly token: string;
  // Cloudflare's `result`: an object, a list of them, a string (tunnel token) or null.
  call(method: 'GET', path: string): Effect.Effect<unknown, ApiError>;
  list(method: 'GET', path: string): Effect.Effect<Json[], ApiError>;
  object(method: 'GET', path: string): Effect.Effect<Json, ApiError>;
}

export interface Cloud {
  readonly cfg: Cluster;
  readonly api: CloudflareApi;
  readonly plan: Plan;
  readonly account: string;
  readonly name: string;
  readdIdp: boolean; // --readd-idp: add back IdP hosts a person removed
  orgSignIn: boolean | undefined; // whether the account lets every app sign in with the client (read once)
}

// agentlab only touches resources named agentlab-<cluster>[-suffix].
export function named(cloud: Pick<Cloud, 'name'>, name: string): string {
  return name ? `${cloud.name} ${name}` : cloud.name;
}

// A Gateway rule agentlab made for this cluster (by its name).
export function isOurs(cloud: Pick<Cloud, 'name'>, rule: Json): boolean {
  const name = s(rule['name']);
  return name === cloud.name || name.startsWith(`${cloud.name} `);
}
