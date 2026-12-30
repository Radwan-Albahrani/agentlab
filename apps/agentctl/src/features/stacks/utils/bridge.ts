// agentlab's build of the WhatsApp bridge (apps/backend/docker/gowa: upstream's image with the program replaced by one
// that has events). Its tags and commands; images.service.ts builds it and render.service.ts runs it.
import { splitImage } from '@agentlab/platform/releases';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { REPO } from '@/core/util.ts';
import { KEEP, local } from './images.ts';
import { BRIDGE_REPOSITORY, isBridge } from './pins.ts';

export const BRIDGE_SOURCE = 'apps/backend/docker/gowa';
export const BRIDGE_POINTER = `${BRIDGE_REPOSITORY}:bridge`; // the newest one that built
const LABEL = 'agentlab.bridge'; // its own content tag
const PIN_LABEL = 'agentlab.bridge.pin'; // the upstream image it is made of

// Marks a build that did not come up: never run again, until the pin or the source makes another.
export const failedTag = (image: string): string => `${image}-failed`;

export function usesBridge(cfg: Cluster): boolean {
  return local(cfg) && cfg.channels.some((c) => c.app === 'whatsapp');
}

// One tag per upstream pin and source, so it is built again only when one of them changes.
export function bridgeTag(pin: string, key: string): string {
  return `${BRIDGE_REPOSITORY}:${splitImage(pin).tag || 'latest'}-${key.slice(0, 12)}`;
}

export const bridgeNowCommand = [
  'docker',
  'image',
  'inspect',
  '-f',
  `{{index .Config.Labels "${LABEL}"}}\t{{index .Config.Labels "${PIN_LABEL}"}}`,
  BRIDGE_POINTER,
];

// [its content tag, the pin it was made of] out of bridgeNowCommand's answer; ['', ''] without one.
export function bridgeNow(rc: number, out: string): [string, string] {
  const [tag = '', pin = ''] = out.trim().split('\t');
  return rc === 0 && isBridge(tag) ? [tag, pin] : ['', ''];
}

export const bridgeTagsCommand = ['docker', 'image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', BRIDGE_REPOSITORY];

export const provenanceCommand = (pin: string): string[] => [
  'docker',
  'buildx',
  'imagetools',
  'inspect',
  pin,
  '--format',
  '{{json .Provenance}}',
];

// The commit upstream's image was built from, as its provenance (covered by the pin's digest) says; '' when it says none.
export function commitOf(provenance: string): string {
  return /"(?:revision|vcs:revision)"\s*:\s*"([0-9a-f]{40})"/.exec(provenance)?.[1] ?? '';
}

export function bridgeBuildCommand(pin: string, commit: string, image: string): string[] {
  return [
    'docker',
    'build',
    '--progress=plain',
    '-t',
    image,
    '-t',
    BRIDGE_POINTER,
    '-f',
    join(REPO, BRIDGE_SOURCE, 'Dockerfile'),
    ...KEEP,
    '--label',
    `${LABEL}=${image}`,
    '--label',
    `${PIN_LABEL}=${pin}`,
    '--build-arg',
    `GOWA_IMAGE=${pin}`,
    '--build-arg',
    `GOWA_COMMIT=${commit}`,
    REPO,
  ];
}

// Whether a failed build's message blames what is built: the patch no longer applies, or no longer compiles.
export function patchFailed(message: string): boolean {
  return /(patch -p1|go build).*did not complete successfully/s.test(message);
}
