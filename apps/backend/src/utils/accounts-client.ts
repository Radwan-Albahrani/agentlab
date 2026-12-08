// How an agent's Accounts app is called, with its key from agentctl's <data>/secrets/accounts/<id>.key: by the gate,
// over the network, and by the host, through the agent's container or on the host agent's own address.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Call, Input, Output } from '@agentlab/core';
import { KEY_HEADER, KEYS_DIR, PORT } from '@agentlab/core/accounts';
import { HOST_AGENT_ADDRESS } from '@agentlab/platform/cluster';
import { readText } from '@agentlab/platform/files';
import { answer, curl } from '@agentlab/platform/rpc/curl';
import type { Host } from '../entry/host/context.ts';

export const TIMEOUT_MS = 2_000;
export const ASK_S = 60;

// The gate's: where an agent's Accounts app is reached, as a client's options.
export function accountsAt(keys: string, agentId: string, upstream: string) {
  const key = /^[\w-]+$/.test(agentId) ? readFileSync(join(keys, `${agentId}.key`), 'utf8').trim() : '';
  return { base: `${upstream.replace(/\/+$/, '')}:${PORT}`, timeoutMs: TIMEOUT_MS, headers: { [KEY_HEADER]: key } };
}

// The host's (contracts' `runtime`, about the agent's T3, which the host never opens itself): `agentId`'s Accounts app in
// container `cid`, where it listens on loopback, or the host agent's on the host's side of the edge network with none:
// its answer, or the CallError it gave.
export async function askAccounts<C extends Call>(
  host: Host,
  agentId: string,
  cid: string | null,
  spec: C,
  input: Input<C>,
): Promise<Output<C>> {
  const key = /^[\w-]+$/.test(agentId) ? (readText(join(host.paths.secrets, KEYS_DIR, `${agentId}.key`)) ?? '') : '';
  const base = cid ? `http://127.0.0.1:${PORT}` : `http://${HOST_AGENT_ADDRESS}:${PORT}`;
  const asked = curl(spec, input, base, { [KEY_HEADER]: key.trim() }, ASK_S);
  const argv = cid ? ['docker', 'exec', '-i', '-u', 'agent', cid, ...asked.argv] : asked.argv;
  const { code, out } = await host.run(argv, { timeoutMs: (ASK_S + 5) * 1000, stdin: asked.stdin });
  return answer(spec, code, out);
}
