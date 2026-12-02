// The service's settings, from its environment (agentctl renders them into the docket container).
export interface Env {
  port: number;
  db: string; // <DOCKET_DATA>/docket.db: <data>/docket mounted at /data
  secrets: string; // <data>/secrets/docket: links/<agent>.key, linear/<board>.key
  cluster: string; // cluster.json
  gateKey: string; // the gate's session.key: proofs are checked with it
  hub: string; // the hub on network agentlab-docket, for notify
  publishedOwner: string; // one-person clusters on a host port: no edge, so no identity headers
  allowNone: boolean; // auth.mode "none" answers only when explicitly allowed (local testing)
}

export function readEnv(env: Record<string, string | undefined> = process.env): Env {
  return {
    port: Number(env['DOCKET_PORT'] ?? 8080),
    db: `${env['DOCKET_DATA'] ?? '/data'}/docket.db`,
    secrets: env['DOCKET_SECRETS'] ?? '/secrets',
    cluster: env['AGENTLAB_CLUSTER'] ?? '/etc/agentlab/cluster.json',
    gateKey: env['DOCKET_GATE_KEY'] ?? '/gate/session.key',
    hub: env['DOCKET_HUB'] ?? 'http://hub:8081', // the hub's internal port, where it hears Docket's notices
    publishedOwner: env['DOCKET_PUBLISHED_OWNER'] ?? '',
    allowNone: env['DOCKET_ALLOW_NONE'] === '1',
  };
}
