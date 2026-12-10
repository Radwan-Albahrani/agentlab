// Agents: `agentctl agent add | set | remove | list | adopt` (command.ts) and root's file access inside the agents'
// folders (folder.service.ts). apply imports this index for the folders, so the index cannot import the command (which
// imports apply): main.ts imports the command by path and builds its layer over this one.
import type { SafeFolder } from '@agentlab/platform/files/safe';
import { AGENT_UID, Util, warn } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { AgentsFolderService, type FolderHandle } from './folder.service.ts';
import { NotAFolder } from './utils/agentfolder.ts';

// The agents' services; need the core.
export const AgentsLayer = AgentsFolderService.layer;

export { AgentsFolderService, type AgentsFolder, type FolderHandle } from './folder.service.ts';
export { NotAFolder } from './utils/agentfolder.ts';
export { limits, nextPorts, type AgentRow } from './utils/agents.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const folders = AgentsFolderService.make(Util.make());

// An opened folder as the code that is not on Effect yet uses it.
export interface AgentFolder {
  close(): void;
  names(suffix?: string): string[];
  isFile(name: string): boolean;
  mtime(name: string): number;
  exists(name: string): boolean;
  read(name: string, limit?: number): string | null;
  readJson(name: string): unknown;
  write(name: string, text: string, uid?: number, mode?: number): void;
  writeJson(name: string, data: unknown, uid?: number, mode?: number): void;
  remove(name: string): void;
}

const plain = (f: FolderHandle): AgentFolder => ({
  close: () => {
    edge.sync(f.close);
  },
  names: (suffix) => edge.sync(f.names(suffix)),
  isFile: (name) => edge.sync(f.isFile(name)),
  mtime: (name) => edge.sync(f.mtime(name)),
  exists: (name) => edge.sync(f.exists(name)),
  read: (name, limit) => edge.sync(f.read(name, limit)),
  readJson: (name) => edge.sync(f.readJson(name)),
  write: (name, text, uid, mode) => {
    edge.sync(f.write(name, text, uid, mode));
  },
  writeJson: (name, data, uid, mode) => {
    edge.sync(f.writeJson(name, data, uid, mode));
  },
  remove: (name) => {
    edge.sync(f.remove(name));
  },
});

// `rel` below `base`, made where missing (each new part the agent's); a link or a file in the way throws NotAFolder.
export const agentDir = (base: string, rel: string, create = true, uid = AGENT_UID): SafeFolder =>
  edge.sync(folders.dir(base, rel, create, uid));

// A step on one agent's files that met a link or a file where a folder belongs: warned, and apply goes on.
export function refused<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (error) {
    if (!(error instanceof NotAFolder)) throw error;
    warn(error.message);
    return undefined;
  }
}

// ENOTDIR (O_NOFOLLOW on a link, or a file) as NotAFolder naming the part in the way; other errors as they are.
export const notAFolder = (base: string, rel: string, error: unknown): unknown =>
  edge.sync(folders.notAFolder(base, rel, error));

// The folder `rel` inside an agent's `home`, for the length of `fn`.
export function withAgentFolder<T>(home: string, rel: string, create: boolean, fn: (f: AgentFolder) => T): T {
  const folder = plain(edge.sync(folders.open(home, rel, create)));
  try {
    return fn(folder);
  } finally {
    folder.close();
  }
}
