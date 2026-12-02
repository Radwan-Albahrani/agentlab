// Inputs both builds read the same way: cluster.json, the gate's session key, and the edge's pass 2 headers.
import type { ClusterJson } from '@agentlab/cluster';
import { exampleCluster } from '@agentlab/cluster/testing';
import { keyBytes, proof } from '@agentlab/scope';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { put } from './process.ts';

// cluster.json in `dir` (the example cluster unless given), as agentctl renders it; -> its path.
export function writeCluster(dir: string, cluster: ClusterJson = exampleCluster()): string {
  return put(join(dir, 'cluster.json'), cluster);
}

// A fresh session.key (hex, 0600) in `dir`, the gate's and the hub's shared key; -> its text.
export function writeSessionKey(dir: string): string {
  const text = randomBytes(32).toString('hex');
  put(join(dir, 'session.key'), `${text}\n`, 0o600);
  return text;
}

export interface Who {
  user: string; // lower-case email
  admin?: boolean;
  agent?: string; // the agent the request is for (a T3 host), '' for the hub
}

// The headers the edge adds after the gate let someone in (X-Agentlab-User, -Admin '1'/'0', -Agent, the gate's proof).
export function signedIn(keyText: string, who: Who): Record<string, string> {
  const admin = who.admin ? '1' : '0';
  const agent = who.agent ?? '';
  return {
    'x-agentlab-user': who.user,
    'x-agentlab-admin': admin,
    'x-agentlab-agent': agent,
    'x-agentlab-proof': proof(keyBytes(keyText), who.user, admin, agent),
  };
}
