// The service's settings, from its environment (agentctl renders them into the docket container).
import type { Trust } from '@agentlab/platform/auth';

export interface Env {
  port: number;
  db: string; // <DOCKET_DATA>/docket.db: <data>/docket mounted at /data
  files: string; // <DOCKET_DATA>/files: uploads and the Linear file cache
  secrets: string; // <data>/secrets/docket: links/<agent>.key, linear/<board>.key
  cluster: string; // cluster.json
  gateKey: string; // the gate's session.key: proofs are checked with it
  hub: string; // the hub on network agentlab-docket, for notify
  publishedOwner: string; // one-person clusters on a host port: no edge, so no identity headers
  // where the hub's published listener reaches Docket: its fixed address on network agentlab-docket, which only the
  // hub and Docket are on
  publishedAddress: string;
  publishedPort: number;
  allowNone: boolean; // auth.mode "none" answers only when explicitly allowed (local testing)
}

// What a listener trusts: only the published one takes a request without a sign-in as the published port's person.
export function trustOf(env: Env, key: Uint8Array | undefined, published: boolean): Trust {
  return { key, publishedOwner: published ? env.publishedOwner : '', allowNone: env.allowNone };
}

export function readEnv(env: Record<string, string | undefined> = process.env): Env {
  return {
    port: Number(env['DOCKET_PORT'] ?? 8080),
    db: `${env['DOCKET_DATA'] ?? '/data'}/docket.db`,
    files: `${env['DOCKET_DATA'] ?? '/data'}/files`,
    secrets: env['DOCKET_SECRETS'] ?? '/secrets',
    cluster: env['AGENTLAB_CLUSTER'] ?? '/etc/agentlab/cluster.json',
    gateKey: env['DOCKET_GATE_KEY'] ?? '/gate/session.key',
    hub: env['DOCKET_HUB'] ?? 'http://hub:8081', // the hub's internal port, where it hears Docket's notices
    publishedOwner: env['DOCKET_PUBLISHED_OWNER'] ?? '',
    publishedAddress: env['DOCKET_PUBLISHED_ADDRESS'] ?? '',
    publishedPort: Number(env['DOCKET_PUBLISHED_PORT'] ?? 8082),
    allowNone: env['DOCKET_ALLOW_NONE'] === '1',
  };
}
