// The layout of the release folder, which everything that runs from it reads: where it is, what a release built for
// containers that mount it holds, and whether a release may be mounted. How a release is built is release.ts.
import { join } from 'node:path';
import { readText } from '../../../utils/util.ts';

export const DIR = '/opt/agentlab/releases';
export const CURRENT = `${DIR}/current`;
// What a release built for containers that mount it holds (.layout): older releases have none, and their images carry
// their code, so a rollback to one goes back to those images. 2: the services' code and the web app; 3: also the agent
// image's commands (bin/), which the agents' containers mount.
export const LAYOUT_FILE = '.layout';
export const LAYOUT = 3;
export const SERVICES_FROM = 2;
export const AGENTS_FROM = 3;
export const BIN = 'bin'; // the agent commands, one bundle each
export const WEB_KEY = '.web-key';
// Where the hub serves the web app from.
export const STATIC = 'apps/hub/static';

// The layout the release at `dir` was built with; 0 for one from before releases were mounted.
export function layout(dir: string): number {
  return Number(readText(join(dir, LAYOUT_FILE))?.trim()) || 0;
}

// Whether the services (gate, hub, Docket, channels) may run from the release at `dir`.
export function mounted(dir: string): boolean {
  return layout(dir) >= SERVICES_FROM;
}

// Whether the agents' containers may run their commands and Accounts from it.
export function agentsMounted(dir: string): boolean {
  return layout(dir) >= AGENTS_FROM;
}
