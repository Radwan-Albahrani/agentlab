// The layout of the release folder, which everything that runs from it reads: where it is, what a release built for
// containers that mount it holds, and whether a release may be mounted. How a release is built is release.ts.
import { join } from 'node:path';
import { loadObject, readText } from '../../../utils/util.ts';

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
// {command: key} of the bundles in BIN: what each was made from (commands.ts).
export const COMMANDS_KEY = '.commands-key';
// Where the hub serves the web app from.
export const STATIC = 'apps/backend/static';
// The entry file of a deploy target (hub, docket, accounts, companion, channels, gate, host) in a release.
export const entry = (target: string): string => `apps/backend/src/entry/${target}.ts`;
// The folder of a target's database migrations (hub, docket, accounts, channels), which its entry reads at start.
export const migrations = (target: string): string => `apps/backend/drizzle/${target}`;
// The folder of the agent commands' entry files, one per command (agent-tools).
export const COMMAND_ENTRIES = 'apps/backend/src/entry/agent-tools';

// The layout the release at `dir` was built with; 0 for one from before releases were mounted.
export function layout(dir: string): number {
  return Number(readText(join(dir, LAYOUT_FILE))?.trim()) || 0;
}

// What the release at `dir` bundled the command `name` from, or null when it records none (an older release). A bundle
// holds the path it was built under, so two builds of the same inputs differ in bytes and agree in this.
export function commandKey(dir: string, name: string): string | null {
  const key = loadObject(join(dir, COMMANDS_KEY))[name];
  return typeof key === 'string' ? key : null;
}

// Whether the services (gate, hub, Docket, channels) may run from the release at `dir`.
export function mounted(dir: string): boolean {
  return layout(dir) >= SERVICES_FROM;
}

// Whether the agents' containers may run their commands and Accounts from it.
export function agentsMounted(dir: string): boolean {
  return layout(dir) >= AGENTS_FROM;
}
