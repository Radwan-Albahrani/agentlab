// Each person's channels service (cluster.json `channels`, from <data>/state/channels.json): its stack (the service,
// its queue, a WhatsApp bridge per WhatsApp channel), its folders, secrets and keys, and the shape of a companion that
// talks to its chat apps through it. Pure render functions, and the files apply makes.
import { CHANNELS_PORT, CHANNELS_UID, GOWA_PORT, WEBHOOK_PORT, type Channel } from '@agentlab/contracts/channels';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { person, type Cluster, type CompanionCfg } from './config.ts';
import type { ClusterChannel } from '@agentlab/cluster';
import * as images from './images.ts';
import * as pins from './pins.ts';
import * as compose from './compose.ts';
import { chown, exists, isDir, readText, writeAtomic, type Plan } from './util.ts';
import type { Doc } from './yaml.ts';

export { CHANNELS_UID };
export const COMPANION_GID = 1000; // companions run as 1000:1000; the service shares their group for the spool and queue
export const STACK_PREFIX = 'agentlab-channels-';
export const KEY_MOUNT = '/channels/key';
export const QUEUE_MOUNT = '/channels-queue';
export const SPOOL_MOUNT = '/spool';

export function stackName(who: string): string {
  return `${STACK_PREFIX}${who}`;
}

// The network a person's channels service shares with their companions and the hub.
export function networkOf(who: string): string {
  return `agentlab-channels-${who}`;
}

export function hubAlias(who: string): string {
  return `channels-${who}`;
}

// The people with channels or companions (a companion always talks through its person's service), sorted.
export function people(cfg: Cluster): string[] {
  return [...new Set([...cfg.channels.map((c) => c.owner), ...cfg.companions.map((c) => personOf(cfg, c))])].sort();
}

// The person's companions, sorted.
export function companionsOf(cfg: Cluster, who: string): string[] {
  return cfg.companions
    .filter((c) => personOf(cfg, c) === who)
    .map((c) => c.name)
    .sort();
}

export function channelsOf(cfg: Cluster, who: string): ClusterChannel[] {
  return cfg.channels.filter((c) => c.owner === who);
}

export function dataDir(cfg: Cluster, who: string): string {
  return `${cfg.data}/channels/${who}`;
}

export function spoolDir(cfg: Cluster, who: string): string {
  return `${dataDir(cfg, who)}/spool`;
}

export function secretsOf(cfg: Cluster, id: string): string {
  return `${cfg.data}/secrets/channels/${id}`;
}

export function keysDir(cfg: Cluster, who: string): string {
  return `${cfg.data}/secrets/channels-keys/${who}`;
}

export function companionKey(cfg: Cluster, who: string, companion: string): string {
  return `${keysDir(cfg, who)}/companions/${companion}.key`;
}

export function sessionOf(cfg: Cluster, who: string, id: string): string {
  return `${dataDir(cfg, who)}/whatsapp/${id}`;
}

export function queueName(who: string): string {
  return `channels-${who}`;
}

// The person a companion works for: its agent's owner.
export function personOf(cfg: Cluster, comp: CompanionCfg): string {
  return person(compose.agentOf(cfg, comp).owner);
}

// The channels a companion is attached to, its default first.
export function attachedOf(
  cfg: Cluster,
  comp: CompanionCfg,
): { channel: string; app: string; bare: boolean; default: boolean }[] {
  const mine = channelsOf(cfg, personOf(cfg, comp)).flatMap((c) => {
    const a = c.attach.find((x) => x.companion === comp.name);
    return a ? [{ channel: c.id, app: c.app, bare: a.bare_ids, default: a.default }] : [];
  });
  return [...mine.filter((m) => m.default), ...mine.filter((m) => !m.default)];
}

// A channel as the service sees it (contracts/channels Channel): bare_ids is only the companion's business.
export function serviceChannel(c: ClusterChannel): Channel {
  return {
    id: c.id,
    app: c.app,
    owner: c.owner,
    label: c.label,
    attach: c.attach.map(({ bare_ids: _bare, ...a }) => a),
  };
}

// The service's own view of its channels, as it applies them at start and on change.
export function channelsFile(cfg: Cluster, who: string): string {
  return `${JSON.stringify({ channels: channelsOf(cfg, who).map(serviceChannel) }, null, 2)}\n`;
}

// A WhatsApp channel's bridge: on that channel's own network with the service, nothing else reaches it.
function gowa(cfg: Cluster, who: string, c: ClusterChannel): Doc {
  return {
    image: pins.image(cfg, 'gowa'),
    restart: 'unless-stopped',
    user: `${compose.GOWA_UID}:${compose.GOWA_UID}`,
    entrypoint: ['/app/whatsapp'],
    command: ['rest'],
    working_dir: '/app',
    environment: {
      APP_PORT: String(GOWA_PORT),
      APP_OS: c.label || 'agentlab', // its name in the phone's Linked devices (the label: attaching restarts nothing)
      APP_UI_ENABLED: 'false',
      APP_UI_AUTO_UPDATE: 'false',
      MCP_ENABLED: 'false',
      WHATSAPP_WEBHOOK: `http://channels:${WEBHOOK_PORT}/whatsapp/${c.id}`,
      WHATSAPP_WEBHOOK_EVENTS: compose.GOWA_EVENTS,
      WHATSAPP_WEBHOOK_IGNORE_JIDS: 'status@broadcast',
      WHATSAPP_AUTO_MARK_READ: 'false',
      WHATSAPP_AUTO_DOWNLOAD_MEDIA: 'false',
      WHATSAPP_FULL_HISTORY_SYNC: 'false',
      WHATSAPP_PRESENCE_ON_CONNECT: 'unavailable',
      WHATSAPP_PRESENCE_PULSE_ENABLED: 'false',
      TZ: cfg.timezone,
    },
    volumes: [`${sessionOf(cfg, who, c.id)}:/app/storages`, `${secretsOf(cfg, c.id)}/whatsapp-gowa.env:/app/.env:ro`],
    tmpfs: [`/app/statics:uid=${compose.GOWA_UID},gid=${compose.GOWA_UID},mode=0700`], // QR codes and media: never kept
    networks: { [`wa-${c.id}`]: { aliases: [`gowa-${c.id}`] } },
    mem_limit: '256m',
    healthcheck: {
      test: ['CMD', 'wget', '-qO-', `http://127.0.0.1:${GOWA_PORT}/health`],
      interval: '30s',
      timeout: '5s',
      retries: 3,
    },
  };
}

// The person's channels stack: the service (as 10003, in the companions' group), its queue, and the bridges.
export function stack(cfg: Cluster, who: string): Doc {
  const mine = channelsOf(cfg, who);
  const whatsapp = mine.filter((c) => c.app === 'whatsapp');
  // its companions call it `channels`; the hub, on every person's channels network, by the person's own name
  const networks: Doc = { [networkOf(who)]: { aliases: ['channels', hubAlias(who)] }, default: {} };
  for (const c of whatsapp) networks[`wa-${c.id}`] = { aliases: ['channels'] };
  const service: Doc = {
    ...(images.local(cfg)
      ? { image: images.ref(cfg, 'channels'), pull_policy: 'never' }
      : { image: images.ref(cfg, 'channels') }),
    restart: 'unless-stopped',
    init: true,
    user: `${CHANNELS_UID}:${COMPANION_GID}`,
    // files it saves for a companion stay its group's (the companion reads and clears them)
    entrypoint: ['sh', '-c', 'umask 007 && exec bun apps/channels/src/main.ts'],
    environment: {
      CHANNELS_PORT: String(CHANNELS_PORT),
      CHANNELS_DATA: '/data',
      CHANNELS_SECRETS: '/secrets',
      CHANNELS_KEYS: '/keys',
      CHANNELS_CONFIG: '/config/channels.json',
      AGENTLAB_QUEUE: compose.QUEUE_SOCKET,
      TZ: cfg.timezone,
    },
    volumes: [
      `${dataDir(cfg, who)}:/data`,
      `${cfg.data}/rendered/channels/${who}:/config:ro`,
      `${keysDir(cfg, who)}:/keys:ro`,
      ...mine.map((c) => `${secretsOf(cfg, c.id)}:/secrets/${c.id}:ro`),
      `${compose.queueDir(cfg, queueName(who))}:${compose.QUEUE_MOUNT}`,
    ],
    networks,
    mem_limit: '384m',
    depends_on: ['queue'],
    stop_grace_period: '30s',
  };
  const services: Record<string, Doc> = {
    channels: service,
    queue: compose.queue(cfg, queueName(who), CHANNELS_UID, COMPANION_GID, '770'),
  };
  for (const c of whatsapp) services[`gowa-${c.id}`] = gowa(cfg, who, c);
  const stackNetworks: Doc = compose.external(networkOf(who));
  for (const c of whatsapp) stackNetworks[`wa-${c.id}`] = {};
  return { services, networks: stackNetworks };
}

// What a companion's container gets on top of its own: where its channels are, its key, their queue and its spool
// folder, and the person's channels network (where the service also asks its hooks).
export function companionShape(
  cfg: Cluster,
  comp: CompanionCfg,
): { environment: Record<string, string>; volumes: string[]; network: string } {
  const who = personOf(cfg, comp);
  const attached = attachedOf(cfg, comp).map(({ channel, app, bare }) => ({ channel, app, bare }));
  return {
    environment: {
      COMPANION_CHANNELS_URL: `http://channels:${CHANNELS_PORT}`,
      COMPANION_CHANNELS: JSON.stringify(attached),
      COMPANION_CHANNELS_KEY: KEY_MOUNT,
      COMPANION_CHANNELS_QUEUE: `${QUEUE_MOUNT}/valkey.sock`,
      COMPANION_SPOOL: SPOOL_MOUNT,
    },
    volumes: [
      `${companionKey(cfg, who, comp.name)}:${KEY_MOUNT}:ro`,
      `${compose.queueDir(cfg, queueName(who))}:${QUEUE_MOUNT}`,
      `${spoolDir(cfg, who)}/${comp.name}:${SPOOL_MOUNT}`,
    ],
    network: networkOf(who),
  };
}

// --- the files apply makes ------------------------------------------------------------------------------------------

function token(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function folder(path: string, uid: number, gid: number, mode: number): void {
  mkdirSync(path, { recursive: true });
  chown(path, uid, gid);
  chmodSync(path, mode);
}

function keyFile(path: string, gid: number): void {
  const key = (readText(path) ?? '').trim() || token(32);
  writeAtomic(path, `${key}\n`, 0o640, { uid: CHANNELS_UID, gid });
}

// A person's channel folders, keys and WhatsApp bridge keys; each made once, owned as the containers need.
export async function files(cfg: Cluster, plan: Plan): Promise<void> {
  for (const who of people(cfg)) {
    const data = dataDir(cfg, who);
    const keys = keysDir(cfg, who);
    const mine = channelsOf(cfg, who);
    const companions = companionsOf(cfg, who);
    const want: [string, number, number, number][] = [
      [data, CHANNELS_UID, CHANNELS_UID, 0o700],
      [spoolDir(cfg, who), CHANNELS_UID, COMPANION_GID, 0o2770],
      ...companions.map((c): [string, number, number, number] => [
        `${spoolDir(cfg, who)}/${c}`,
        COMPANION_GID,
        COMPANION_GID,
        0o2770,
      ]),
      [`${data}/whatsapp`, 0, 0, 0o755],
      ...mine
        .filter((c) => c.app === 'whatsapp')
        .map((c): [string, number, number, number] => [
          sessionOf(cfg, who, c.id),
          compose.GOWA_UID,
          compose.GOWA_UID,
          0o700,
        ]),
      // only the service lists these; a companion and a bridge get their one file bind-mounted
      [keys, CHANNELS_UID, CHANNELS_UID, 0o700],
      [`${keys}/companions`, CHANNELS_UID, CHANNELS_UID, 0o700],
      ...mine.map((c): [string, number, number, number] => [secretsOf(cfg, c.id), CHANNELS_UID, CHANNELS_UID, 0o700]),
    ];
    for (const [path, uid, gid, mode] of want) {
      if (isDir(path)) continue;
      await plan.do(`create ${path}`, null, () => {
        folder(path, uid, gid, mode);
      });
    }
    if (!exists(`${keys}/control.key`)) {
      await plan.do(`create ${who}'s channels control key`, null, () => {
        keyFile(`${keys}/control.key`, 0);
      });
    }
    for (const c of companions) {
      if (exists(companionKey(cfg, who, c))) continue;
      await plan.do(`create ${c}'s key for ${who}'s channels`, null, () => {
        keyFile(companionKey(cfg, who, c), COMPANION_GID);
      });
    }
    for (const c of mine.filter((x) => x.app === 'whatsapp')) {
      const env = `${secretsOf(cfg, c.id)}/whatsapp-gowa.env`;
      if (exists(env)) continue;
      const text = `APP_BASIC_AUTH=channels:${token(16)}\nWHATSAPP_WEBHOOK_SECRET=${token(32)}\n`;
      await plan.do(`create ${c.id}'s WhatsApp bridge keys`, null, () => {
        writeAtomic(env, text, 0o640, { uid: CHANNELS_UID, gid: compose.GOWA_UID });
      });
    }
  }
}
