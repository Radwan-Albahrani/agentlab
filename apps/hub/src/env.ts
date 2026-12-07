// What the hub reads from its environment: the folders agentctl mounts into its container, and its few switches.
import { COMPANION_PORT } from '@agentlab/contracts/hub-companion';
import { join } from 'node:path';

export interface Env {
  config: string; // cluster.json (re-read when it changes)
  watch: string; // the host watcher's output: usage, containers, events, logs, peeks
  rendered: string; // <data>/rendered (read-only): the compose files the Configs screen shows
  companions: string; // <data>/companions: what each companion publishes, and the config.db the hub writes
  secrets: string; // <data>/secrets
  agents: string; // tests: <folder>/<id>; otherwise '' and each agent's own path
  data: string; // the hub's own state: display, snoozes, Bark settings, web push keys and subscriptions
  t3: string; // tests: '<folder>/{id}/...'; otherwise under the agent's own path
  static: string; // the built web app
  gateKey: string; // the gate's session.key, which signs X-Agentlab-Proof
  extraSecrets: string; // an optional host folder of other secrets, shown under its own label
  extraSecretsMap: string;
  extraSecretsLabel: string;
  agentUrl: string; // tests: a '{id}' URL template instead of each agent's upstream + :8790
  t3Url: string; // tests: a '{id}' URL template instead of each agent's upstream + :3773
  docketUrl: string; // the Docket service, on network agentlab-docket
  docketPublishedUrl: string; // its listener for the published port's person, which the published listener uses
  companionUrl: string; // each companion's API, '{name}' its name (on its agent's network)
  hostSocket: string; // the host API's unix socket
  barkUrl: string; // empty: phone pushes are off
  barkPublic: string; // the Bark server's address for the phone app
  publishedOwner: string; // one-person clusters on a host port: there is no edge, so no identity headers
  // where the published port arrives: the hub's address on a network of its own, which no other container is on
  publishedAddress: string;
  publishedPort: number;
  allowNone: boolean; // auth.mode "none" answers only with this set (local testing)
  approvalKey: string; // its Ed25519 private key for the owner's Allow, Merge and Undo on a watch (@agentlab/contracts/approval)
  port: number;
  internalPort: number; // the Docket service's notices (network agentlab-docket only; the edge never routes there)
  queue: string; // the hub's own Valkey socket (AGENTLAB_QUEUE)
}

export function readEnv(env: Record<string, string | undefined> = process.env): Env {
  const data = env['NOTIFY_DATA'] ?? '/data';
  return {
    config: env['HUB_CONFIG'] ?? '/etc/agentlab/cluster.json',
    watch: env['WATCH_DIR'] ?? '/watch',
    rendered: env['RENDERED_DIR'] ?? '/rendered',
    companions: env['COMPANIONS_DIR'] ?? '/companions',
    secrets: env['SECRETS_DIR'] ?? '/secrets',
    agents: env['AGENTS_DIR'] ?? '',
    data,
    t3: env['NOTIFY_T3'] ?? '',
    static: env['HUB_STATIC'] ?? join(import.meta.dir, '..', 'static'),
    gateKey: env['HUB_GATE_KEY'] ?? '/secrets/gate/session.key',
    extraSecrets: env['HUB_EXTRA_SECRETS'] ?? '',
    extraSecretsMap: env['HUB_EXTRA_SECRETS_MAP'] ?? '',
    extraSecretsLabel: env['HUB_EXTRA_SECRETS_LABEL'] || 'Other secrets',
    agentUrl: env['HUB_AGENT_URL'] ?? '',
    t3Url: env['HUB_T3_URL'] ?? '',
    docketUrl: env['HUB_DOCKET_URL'] ?? 'http://docket:8080',
    docketPublishedUrl: env['HUB_DOCKET_PUBLISHED_URL'] ?? '',
    companionUrl: env['HUB_COMPANION_URL'] ?? `http://companion-{name}:${COMPANION_PORT}`,
    hostSocket: env['HUB_HOST_SOCKET'] ?? '/host/host.sock',
    barkUrl: env['BARK_URL'] ?? '',
    barkPublic: env['BARK_PUBLIC'] ?? '',
    publishedOwner: env['HUB_PUBLISHED_OWNER'] ?? '',
    publishedAddress: env['HUB_PUBLISHED_ADDRESS'] ?? '',
    publishedPort: Number(env['HUB_PUBLISHED_PORT'] ?? '8082'),
    allowNone: env['HUB_ALLOW_NONE'] === '1',
    approvalKey: env['HUB_APPROVAL_KEY'] ?? join(env['SECRETS_DIR'] ?? '/secrets', 'approvals', 'hub.key'),
    port: Number(env['HUB_PORT'] ?? '8080'),
    internalPort: Number(env['HUB_INTERNAL_PORT'] ?? '8081'),
    queue: env['AGENTLAB_QUEUE'] ?? '',
  };
}
