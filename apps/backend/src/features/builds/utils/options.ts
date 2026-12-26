import type { ClusterJson } from '@agentlab/platform/cluster';
import { Context } from 'effect';

export interface BuildsSettings {
  dir: string; // <data>/builds
  secrets: string; // Docket's secrets folder: links/<agent>.key
  url?: (agent: ClusterJson['agents'][number]) => string; // the agent's Accounts app
  transfers?: number; // files moving at once
  full?: (bytes: number) => boolean; // the disk can't take that much (a test's own)
}

export class BuildsOptions extends Context.Service<BuildsOptions, BuildsSettings>()('agentlab/builds/BuildsOptions') {}
